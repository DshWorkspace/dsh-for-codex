import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import protobuf from 'protobufjs'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { background, chunk, input, notification, sessionId, step, terminal, untilLog } from './support/acp-history.mjs'

const success = { stopReason: 'end_turn' }
const text = value => [{ type: 'text', text: value }]
const tool = (name = 'run_command', toolCallId = 'cli-1') => ({
  sessionUpdate: 'tool_call', name, toolCallId, status: 'in_progress', rawInput: { CommandLine: 'build' },
})
const complete = { sessionUpdate: 'tool_call_update', toolCallId: 'cli-1', status: 'completed' }
const boundary = { sessionUpdate: 'usage_update', used: 15, size: 1_000_000 }
const ends = record => record.snapshot.log.filter(entry => entry.kind === 'done')
function events(record) {
  const { log, status } = record.snapshot
  return projectAcpEvents(log, status, 'agy').map(row => row.event)
}

async function online(t) {
  const requests = []
  const f = await terminal(t, method => {
    if (method !== 'session/prompt') return {}
    const result = Promise.withResolvers()
    requests.push(result)
    return result.promise
  })
  const { record, transport, history } = f
  transport.agent.notify = async method => f.calls.push([method])
  record.useNewSession(transport, {}, await transport.ready)
  const send = (id, content = id, mode) => history.use(record, t.signal, () => record.prompt(id, text(content), mode))
  t.after(() => record.disconnect(new Error('closed')))
  return { ...f, requests, send }
}

test('agy 两次 prompt 任意顺序回执都保留插话后的回复，末次回执才领取队列', async t => {
  for (const first of [0, 1]) {
    const { record, send, requests } = await online(t)
    await send('original')
    await send('steer', 'added', 'steer')
    await send('queued')
    requests[first].resolve(success)
    await tick()
    assert.equal(record.running, true)
    assert.equal(ends(record).length, 0)
    assert.equal(requests.length, 2)
    record.update(chunk('agent', 'new reply'))
    requests[1 - first].resolve(success)
    await tick()
    assert.equal(requests.length, 3)
    assert.deepEqual(ends(record).map(row => row.stopReason), ['end_turn'])
    assert.equal(acpHistoryTurns(record.snapshot.log).length, 2)
    assert.equal(events(record).filter(e => e.type === 'assistant/message').length, 1)
  }
})

test('agy 的空白和纯思考成功回执暂停队列，取消、命令、图片和工具保持原生结果', async t => {
  for (const [prompt, updates, stopReason, failure] of [
    ['normal', [chunk('agent', '\n')], 'end_turn', true],
    ['normal', [{ ...chunk('agent', 'thinking'), sessionUpdate: 'agent_thought_chunk' }], 'end_turn', true],
    ['normal', [], 'cancelled', false],
    ['/clear', [], 'end_turn', false],
    ['normal', [tool(), complete], 'end_turn', false],
    ['normal', [{ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } }], 'end_turn', false],
  ]) {
    const { record, requests, send } = await online(t)
    await send('request', prompt)
    if (failure) await send('later')
    for (const update of updates) record.update(update)
    requests[0].resolve({ stopReason })
    await untilLog(record, () => !record.running)
    assert.equal(requests.length, 1)
    const [end] = ends(record)
    assert.equal(end.stopReason, failure ? 'error' : stopReason)
    if (failure) {
      assert.match(end.error, /未返回有效回复/)
      assert.equal(record.snapshot.queuePaused, true)
      assert.deepEqual(record.snapshot.acceptedRequestIds, ['request', 'later'])
      assert.equal(events(record).at(-1).data.reason.kind, 'error')
    }
  }
})

test('agy 执行器发出警告后返回成功时显示脱敏错误，普通回复不按关键词误判', async t => {
  const { record, send, requests } = await online(t)
  await send('normal')
  record.update(chunk('agent', '解释 API error (attempt 2): 429'))
  requests[0].resolve(success)
  await tick()
  assert.equal(ends(record)[0].error, undefined)
  await send('failure')
  record.update(chunk('agent', '\n⚠ agent executor error: generating and executing: Error 429, Message: secret\n'))
  requests[1].resolve(success)
  await tick()
  assert.match(ends(record)[1].error, /限流/)
  assert.doesNotMatch(JSON.stringify(record.snapshot), /secret/)
})

test('agy 启动等待只提示一次，审批优先，进展、取消和断线撤销旧计时', async t => {
  const { record, send, requests } = await online(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('normal')
  t.mock.timers.tick(59_999)
  assert.equal(record.snapshot.agyProgress, undefined)
  t.mock.timers.tick(1)
  assert.equal(record.snapshot.agyProgress.kind, 'waiting')
  const rev = record.revision
  t.mock.timers.tick(60_000)
  assert.equal(record.revision, rev)
  assert.equal(record.running, true)
  const pending = record.requestPermission('session/request_permission', {
    sessionId, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }], toolCall: tool(),
  }, t.signal)
  t.mock.timers.tick(120_000)
  assert.equal(record.snapshot.agyProgress, undefined)
  assert.equal(record.snapshot.permissions.length, 1)
  record.settlePermission(record.snapshot.permissions[0].requestId, 'allow')
  await pending
  t.mock.timers.tick(60_000)
  assert.equal(record.snapshot.agyProgress.kind, 'waiting')
  record.update(chunk('agent', 'part'))
  assert.equal(record.snapshot.agyProgress, undefined)
  await record.cancel()
  requests[0].resolve({ stopReason: 'cancelled' })
  await tick()
  t.mock.timers.tick(120_000)
  assert.equal(record.snapshot.agyProgress, undefined)
  assert.equal(ends(record)[0].stopReason, 'cancelled')
})

test('agy 在线重试只匹配本轮，关页继续观察，重连不重发，进展后清除提示', { timeout: 4500 }, async t => {
  const f = await online(t)
  const { record, send, requests } = f
  const page = new AbortController()
  await f.history.watch(record, page.signal)
  await send('go')
  page.abort()
  const retry = step(1, 'ERROR_MESSAGE', undefined, { error: 'API error (attempt 3): request failed: stream idle timeout (5m0s) private, retrying in 4.5s' })
  await writeFile(f.full, input(0, 'different') + retry)
  await f.history.read(record)
  assert.equal(record.snapshot.agyProgress, undefined)
  await writeFile(f.full, input(0, 'go') + retry)
  await untilLog(record, () => record.snapshot.agyProgress?.kind === 'retry')
  assert.deepEqual(record.snapshot.agyProgress, { kind: 'retry', reason: 'timeout', attempt: 3, seconds: 4.5 })
  await f.history.watch(record, t.signal)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(JSON.stringify(record.snapshot), /private|ERROR_MESSAGE/)
  record.update(chunk('agent', 'recovered'))
  assert.equal(record.snapshot.agyProgress, undefined)
  requests[0].resolve(success)
  await tick()
  assert.deepEqual(ends(record).map(item => item.stopReason), ['end_turn'])
  assert.equal(events(record).filter(event => event.type === 'assistant/message').length, 1)
})

test('终端重试和空回复使用原生错误状态，历史改写能撤回，无原始诊断泄露', async t => {
  const f = await terminal(t)
  const start = input(0, 'question')
  await writeFile(f.full, start + step(1, 'ERROR_MESSAGE', undefined, { error: 'API error (attempt 1): Error 503, Message: private' }))
  await f.history.read(f.record)
  assert.deepEqual(f.record.snapshot.agyProgress, { kind: 'retry', attempt: 1, reason: 'service' })
  await appendFile(f.full, step(2, 'PLANNER_RESPONSE', '\n', { thinking: 'thinking' }))
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.agyProgress, undefined)
  assert.match(events(f.record).at(-1).data.reason.error.message, /未返回有效回复/)
  assert.doesNotMatch(JSON.stringify(f.record.snapshot), /private/)
  await writeFile(f.full, start + step(1, 'PLANNER_RESPONSE', 'ok'))
  await f.history.read(f.record)
  assert.equal(events(f.record).at(-1).data.reason.kind, 'completed')
})

// 依据隔离 agy acp 1.5.25 的三种原生行编码。夹具独立写入字节，避免读写共用同一份错误的字段声明。
async function steps(t, f) {
  const root = join(f.transport.antigravityHome, 'conversations')
  await mkdir(root)
  const file = join(root, sessionId + '.db')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)')
  const save = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)')
  t.after(() => db.close())
  return {
    file,
    input(index, value) {
      save.run(index, 14, 3, 0, protobuf.Writer.create().uint32(154).fork().uint32(18).string(value).ldelim().finish())
    },
    reply(index, value, tool = false) {
      const data = protobuf.Writer.create().uint32(162).fork().uint32(10).string(value)
      if (tool) data.uint32(58).bytes(new Uint8Array([1]))
      save.run(index, 15, 3, 0, data.ldelim().finish())
    },
    error(index, message) {
      save.run(index, 17, 3, 0, protobuf.Writer.create().uint32(194).fork().uint32(26).fork()
        .uint32(18).string(message).ldelim().ldelim().finish())
    },
  }
}

test('agy 仅在数据库新步骤和本轮回复吻合时收尾，迟到的旧回执不推进下一轮', async t => {
  const f = await online(t)
  const { record, send, requests } = f
  const db = await steps(t, f)
  db.input(0, 'again')
  db.reply(1, 'answer')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('first', 'again')
  await send('second', 'again')
  record.update(chunk('agent', 'answer'))
  const check = () => { record.update(boundary); t.mock.timers.tick(10_000) }
  check()
  assert.equal(ends(record).length, 0)
  db.input(2, 'wrong')
  db.reply(3, 'answer')
  check()
  assert.equal(ends(record).length, 0)
  db.input(2, 'again')
  db.reply(3, 'answer', true)
  check()
  assert.equal(ends(record).length, 0)
  db.reply(3, 'answer')
  record.update(boundary)
  t.mock.timers.tick(9_999)
  assert.equal(requests.length, 1)
  t.mock.timers.tick(1)
  assert.equal(requests.length, 2)
  requests[0].resolve({ stopReason: 'cancelled' })
  await tick()
  assert.equal(record.running, true)
  assert.deepEqual(ends(record).map(row => row.stopReason), ['end_turn'])
  record.update(chunk('agent', 'second reply'))
  requests[1].resolve(success)
  await tick()
  assert.equal(ends(record).length, 2)
  assert.equal(record.snapshot.queuePaused, false)
})

test('插话尚未落盘、审批未决和工具运行时，正确的最后一句也不能结束 agy', async t => {
  const f = await online(t)
  const { record, send } = f
  const db = await steps(t, f)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('main')
  db.input(0, 'main')
  db.reply(1, 'one')
  record.update(chunk('agent', 'one'))
  record.update(boundary)
  await send('also', 'also', 'steer')
  record.update(boundary)
  t.mock.timers.tick(10_000)
  assert.equal(record.running, true)
  db.input(2, 'also')
  db.reply(3, 'two')
  record.update(chunk('agent', '\n\ntwo'))
  record.update(boundary)
  const pending = record.requestPermission('session/request_permission', {
    sessionId, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }], toolCall: tool(),
  }, t.signal)
  t.mock.timers.tick(10_000)
  assert.equal(record.snapshot.permissions.length, 1)
  record.settlePermission(record.snapshot.permissions[0].requestId, 'allow')
  await pending
  record.update(tool())
  record.update(chunk('agent', 'two'))
  record.update(boundary)
  t.mock.timers.tick(10_000)
  assert.equal(record.running, true)
  record.update(complete)
  record.update(boundary)
  t.mock.timers.tick(10_000)
  assert.equal(record.running, true)
  db.reply(4, 'after tool')
  record.update(chunk('agent', 'after tool'))
  record.update(boundary)
  t.mock.timers.tick(10_000)
  assert.equal(record.running, false)
  assert.equal(ends(record).length, 1)
})

test('agy 步骤库 WAL 独自上报重试和失败，历史与在线消息均不回传服务器原文', { timeout: 4000 }, async t => {
  const f = await online(t)
  const db = await steps(t, f)
  const { record, send, requests } = f
  await send('first')
  db.input(0, 'first')
  db.error(1, 'API error (attempt 2): stream idle timeout private')
  await untilLog(record, () => record.snapshot.agyProgress?.attempt === 2)
  db.error(2, 'agent executor error: generating and executing: Error 401, Message: private')
  await untilLog(record, () => record.snapshot.agyProgress?.kind === 'failure')
  requests[0].resolve(success)
  await tick()
  assert.match(ends(record)[0].error, /身份验证/)
  assert.doesNotMatch(JSON.stringify(record.snapshot), /private/)
  const ext = await terminal(t)
  const external = await steps(t, ext)
  external.input(0, 'outside')
  external.error(1, 'agent executor error: generating and executing: Error 401, Message: private')
  await writeFile(ext.full, input(0, 'outside'))
  await ext.history.read(ext.record)
  assert.equal(ext.record.snapshot.status, 'idle')
  assert.match(events(ext.record).at(-1).data.reason.error.message, /身份验证/)
  assert.doesNotMatch(JSON.stringify(ext.record.snapshot), /private/)
})

test('agy 唤醒之前发起的并行工具迟到时，空闲摘要不能替代唤醒后的模型回复', async t => {
  const f = await terminal(t)
  using summary = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  summary.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, step_count INT, status TEXT, not_fully_idle INT)')
  summary.prepare("INSERT INTO conversation_summaries VALUES (?,5,'CASCADE_RUN_STATUS_IDLE',0)").run(sessionId)
  const task = sessionId + '/task-2'
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', '', {
    tool_calls: [{ name: 'run_command' }, { name: 'read_file' }],
  }) + background(2) + notification(4, task, 'Task id "' + task + '" finished with result:') + step(3, 'GENERIC', 'ok'))
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.status, 'running')
  assert.equal(f.record.snapshot.agyProgress.kind, 'finishing')
  await appendFile(f.full, step(5, 'PLANNER_RESPONSE', 'done'))
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.status, 'idle')
})

test('agy 迟到的低序号工具行不能遮住同轮步骤库的额度错误', async t => {
  const f = await terminal(t)
  const db = await steps(t, f)
  db.input(0, 'go')
  db.error(6, 'RESOURCE_EXHAUSTED (code 429): private')
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', '', { tool_calls: [{ name: 'run_command' }] })
    + background(2) + notification(3, sessionId + '/task-2', 'Task id "' + sessionId + '/task-2" finished with result:')
    + step(4, 'PLANNER_RESPONSE', '', { tool_calls: [{ name: 'read_file' }] }) + step(5, 'GENERIC', 'ok'))
  await f.history.read(f.record)
  await appendFile(f.full, step(4, 'PLANNER_RESPONSE', '', { tool_calls: [{ name: 'read_file' }] }))
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.status, 'idle')
  assert.equal(f.record.snapshot.log.at(-1).update.errorCode, 'RATE_LIMIT')
  assert.doesNotMatch(JSON.stringify(f.record.snapshot.log), /private/)
  db.input(0, 'different')
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.status, 'running')
  assert.equal(f.record.snapshot.log.some(entry => entry.update?.errorCode), false)
})

const helper = { name: 'invoke_subagent', args: { Role: 'review' } }
function launch(index, id) {
  return step(index, 'GENERIC', 'Created At: now\nCompleted At: later\nCreated the following subagent:\n{\n  "conversationId": "' + id + '",\n  "logAbsoluteUri": "file:///forbidden"\n}')
}

test('agy 分支只排除原生分叉点之前属于祖先的子任务，保留分支自己的工作', async t => {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  using summary = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summary.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT);
    INSERT INTO conversation_summaries VALUES ('a','original'), ('b','other'), ('c','original')`)
  await mkdir(join(home, 'conversations'))
  using db = new DatabaseSync(join(home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE parent_references(idx INTEGER PRIMARY KEY, data BLOB)')
  const fork = db.prepare('INSERT INTO parent_references VALUES (?,?)')
  fork.run(0, protobuf.Writer.create().uint32(16).uint32(3).uint32(50).string('original').finish())
  fork.run(1, protobuf.Writer.create().uint32(16).uint32(6).uint32(50).string('intermediate').finish())
  summary.exec('ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB')
  summary.prepare('INSERT INTO conversation_summaries VALUES (?, NULL, ?)').run(sessionId,
    protobuf.Writer.create().uint32(194).string('intermediate').finish())
  await writeFile(f.full, input(0, 'start') + step(1, 'PLANNER_RESPONSE', '', { tool_calls: [helper, helper] })
    + launch(2, 'a') + launch(3, 'b') + step(4, 'PLANNER_RESPONSE', '', { tool_calls: [helper, helper] })
    + launch(5, 'c') + launch(6, 'local') + step(7, 'PLANNER_RESPONSE', 'waiting'))
  const tasks = () => f.record.snapshot.acpManagement.tasks.map(task => task.id)
  await f.history.read(f.record)
  assert.deepEqual(tasks(), ['b', 'c', 'local'])
  assert.equal(f.record.snapshot.forkedFromId, 'intermediate')
  assert.equal(f.record.snapshot.status, 'running')
  await appendFile(f.full, ['b', 'c', 'local'].map((id, i) => notification(8 + i, 'system', 'Subagent ' + id + ' has gone idle.')).join('')
    + step(11, 'PLANNER_RESPONSE', 'done'))
  await f.history.read(f.record)
  assert.deepEqual(tasks(), [])
  assert.equal(f.record.snapshot.status, 'idle')
})

test('终端的子智能体启动和普通消息不能当作退出，系统空闲或同父会话空闲才移除', async t => {
  const f = await terminal(t)
  const { record, history } = f
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT, not_fully_idle INTEGER, parent_conversation_id TEXT)')
  const idle = db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, ?)")
  idle.run(sessionId, 5, null)
  idle.run('a', 5, 'different')
  const start = input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, { tool_calls: [helper, helper] })
    + launch(2, 'a') + launch(3, 'b') + step(4, 'PLANNER_RESPONSE', 'waiting')
  const ids = () => record.snapshot.acpManagement.tasks.map(item => item.id)
  await writeFile(f.full, start)
  await history.read(record)
  assert.deepEqual(ids(), ['a', 'b'])
  assert.equal(record.snapshot.status, 'running')
  await appendFile(f.full, notification(5, 'a', 'checking') + notification(6, 'other', 'Subagent b has gone idle.'))
  await history.read(record)
  assert.deepEqual(ids(), ['a', 'b'])
  idle.run('a', 5, sessionId)
  await history.read(record)
  assert.deepEqual(ids(), ['b'])
  await appendFile(f.full, notification(7, 'system', 'Subagent b has gone idle. Private content'))
  await history.read(record)
  assert.deepEqual(ids(), [])
  assert.equal(record.snapshot.status, 'running')
  await appendFile(f.full, step(8, 'PLANNER_RESPONSE', 'done'))
  await history.read(record)
  assert.equal(record.snapshot.status, 'idle')
  assert.doesNotMatch(JSON.stringify(record.snapshot.log), /Private content|checking|forbidden/)
})

test('agy 主回执先到时保留后台工作，跨页面接收唤醒和最后回复后只发送一次队列', { timeout: 4500 }, async t => {
  const f = await online(t)
  const { record, requests, send } = f
  await send('start')
  await send('queued')
  record.update(tool())
  record.update({ ...tool('invoke_subagent', 'cli-2'), rawInput: helper.args })
  record.update({ ...complete, toolCallId: 'cli-2' })
  record.update(chunk('agent', 'wait'))
  await writeFile(f.full, input(0, 'start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }, helper],
  }) + background(2) + launch(3, 'a') + step(4, 'PLANNER_RESPONSE', 'wait'))
  requests[0].resolve(success)
  const tasks = () => record.snapshot.acpManagement.tasks
  await untilLog(record, () => tasks().length === 2)
  assert.ok(tasks().every(row => !row.canStop))
  const original = events(record).filter(e => e.type === 'tool/call')
  assert.equal(JSON.parse(original[0].data.arguments).run_in_background, true)
  assert.equal(events(record).filter(e => e.type === 'tool/result').length, 2)
  assert.equal(record.running, true)
  assert.equal(requests.length, 1)
  const page = new AbortController()
  await f.history.watch(record, page.signal)
  page.abort()
  const id = sessionId + '/task-2'
  await appendFile(f.full, notification(5, id, 'Task id "' + id + '" finished with result:\nDuration: 1s\nCommand exited with code 0.'))
  await untilLog(record, () => tasks().length === 1)
  assert.equal(tasks()[0].kind, 'child')
  await appendFile(f.full, notification(6, 'system', 'Subagent a has gone idle.'))
  await untilLog(record, () => !tasks().length)
  assert.equal(record.snapshot.agyProgress.kind, 'finishing')
  assert.equal(requests.length, 1)
  await f.history.watch(record, t.signal)
  record.update(complete)
  record.update(chunk('agent', 'done'))
  record.update(boundary)
  assert.equal(requests.length, 2)
  assert.equal(ends(record).length, 1)
  assert.equal(record.snapshot.log.filter(e => e.kind === 'prompt').length, 2)
  assert.doesNotMatch(JSON.stringify(record.snapshot), /forbidden|SYSTEM_MESSAGE/)
})

// agy 1.6.1 的 schedule 在每次触发时发送系统消息，直到最后一次才更新 ACP 工具。
const cron = { CronExpression: '30 * * * *', MaxIterations: 2, Prompt: 'private reminder' }
function scheduled(inputArgs) {
  return input(0, 'start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'schedule', args: inputArgs }],
  }) + background(2) + step(3, 'PLANNER_RESPONSE', 'registered')
}

test('agy 定时任务两次触发之间显示空闲，唤醒时恢复运行，最后一次收尾后再领取队列', async t => {
  const f = await online(t)
  const { record, send, requests, history } = f
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('start')
  await send('queued')
  record.update({ ...tool('schedule'), rawInput: cron })
  await writeFile(f.full, scheduled(cron))
  await history.read(record)
  const id = sessionId + '/task-2'
  const check = () => {
    t.mock.timers.tick(60_000)
    assert.equal(record.snapshot.info.running, false)
    assert.equal(record.snapshot.agyProgress?.kind, 'scheduled')
    assert.equal(record.busy, true)
    assert.equal(record.snapshot.status, 'running')
    assert.deepEqual(record.snapshot.acpManagement.tasks, [
      { kind: 'task', id, command: 'schedule 30 * * * *', canStop: false, scheduled: true },
    ])
    assert.equal(requests.length, 1)
    assert.equal(ends(record).length, 0)
  }
  assert.equal(record.snapshot.info.running, true)
  record.update(chunk('agent', 'registered'))
  record.updateInfo({ running: true })
  check()
  record.update(chunk('agent', '\n'))
  assert.equal(record.snapshot.info.running, false)
  await appendFile(f.full, notification(4, id, 'private reminder (iteration 1)'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, true)
  assert.equal(record.snapshot.agyProgress, undefined)
  assert.equal(record.snapshot.acpManagement.tasks.length, 1)
  record.update(chunk('agent', 'checked'))
  record.update(boundary)
  assert.equal(record.snapshot.info.running, true)
  await appendFile(f.full, step(5, 'PLANNER_RESPONSE', 'checked'))
  await history.read(record)
  check()
  record.update({ ...complete, name: 'schedule' })
  assert.equal(record.snapshot.info.running, true)
  assert.deepEqual(record.snapshot.acpManagement.tasks, [])
  assert.equal(requests.length, 1)
  record.update(chunk('agent', 'finished'))
  requests[0].resolve(success)
  await tick()
  assert.equal(requests.length, 2)
  assert.equal(ends(record).length, 1)
})

test('定时任务的日志先于 ACP 工具到达也能关联，结束后旧启动行不能重新激活任务', async t => {
  const f = await online(t)
  const { record, send, requests, history } = f
  await send('start')
  await writeFile(f.full, scheduled(cron))
  await history.read(record)
  assert.deepEqual(record.snapshot.acpManagement.tasks, [])
  record.update({ ...tool('schedule'), rawInput: cron })
  assert.equal(record.snapshot.acpManagement.tasks.length, 1)
  record.update(complete)
  await appendFile(f.full, step(4, 'PLANNER_RESPONSE', 'done'))
  await history.read(record)
  assert.deepEqual(record.snapshot.acpManagement.tasks, [])
  record.update(chunk('agent', 'done'))
  requests[0].resolve(success)
  await tick()
  assert.equal(record.running, false)
})

test('定时唤醒时 ACP 先到的相同答复不能复用上次步骤，其他工具未结束时仍显示运行', async t => {
  const f = await online(t)
  const { record, send, history } = f
  await send('start')
  record.update({ ...tool('schedule'), rawInput: cron })
  record.update(chunk('agent', 'registered'))
  await writeFile(f.full, scheduled(cron))
  await history.read(record)
  assert.equal(record.snapshot.info.running, false)
  record.update(chunk('agent', 'registered'))
  assert.equal(record.snapshot.info.running, true)
  await appendFile(f.full, notification(4, sessionId + '/task-2', 'reminder') + step(5, 'PLANNER_RESPONSE', 'registered'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, false)
  record.update(tool('read_file', 'read'))
  record.update(chunk('agent', 'also done'))
  await appendFile(f.full, step(6, 'PLANNER_RESPONSE', 'also done'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, true)
  assert.equal(record.snapshot.agyProgress, undefined)
})

test('并行后台命令结束并收到收尾回复后，剩余定时任务才允许前台空闲', async t => {
  const f = await online(t)
  const { record, send, history } = f
  await send('start')
  record.update({ ...tool('schedule'), rawInput: cron })
  record.update(tool('run_command', 'build'))
  await writeFile(f.full, input(0, 'start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'schedule', args: cron }, { name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2) + background(3) + step(4, 'PLANNER_RESPONSE', 'registered'))
  record.update(chunk('agent', 'registered'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, true)
  assert.equal(record.snapshot.agyProgress.kind, 'background')
  const id = sessionId + '/task-3'
  await appendFile(f.full, notification(5, id, 'Task id "' + id + '" finished with result:\nDuration: 1s\nCommand exited with code 0.')
    + step(6, 'PLANNER_RESPONSE', 'finished'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, true)
  record.update(boundary)
  record.update(chunk('agent', 'finished'))
  assert.equal(record.snapshot.info.running, false)
  assert.equal(record.snapshot.acpManagement.tasks.length, 1)
  await send('steered', 'extra', 'steer')
  assert.equal(record.snapshot.info.running, true)
})

test('agy 后台命令缺失退出通知时，核对启动时间、工具、结束状态和空闲摘要', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  using summary = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summary.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT, step_count INT, status TEXT, not_fully_idle INT)')
  summary.prepare("INSERT INTO conversation_summaries VALUES (?,4,'CASCADE_RUN_STATUS_IDLE',0)").run(sessionId)
  await mkdir(join(home, 'conversations'))
  using db = new DatabaseSync(join(home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
  const save = db.prepare('INSERT OR REPLACE INTO steps VALUES (2,132,?,?)')
  const update = async (status, time, tool = 'run_command') => {
    const meta = protobuf.Writer.create().uint32(10).fork().uint32(8).uint64(time).ldelim()
      .uint32(34).fork().uint32(18).string(tool).ldelim()
    if (status !== 2) meta.uint32(66).fork().uint32(8).uint64(time + 30).ldelim()
    save.run(status, meta.finish())
    await f.history.read(f.record)
    return f.record.snapshot.acpManagement.tasks.length
  }
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', '', { tool_calls: [{ name: 'run_command' }] })
    + background(2) + step(3, 'PLANNER_RESPONSE', 'waiting'))
  assert.equal(await update(2, 1700000002), 1)
  assert.equal(await update(6, 1700000001), 1)
  assert.equal(await update(6, 1700000002, 'schedule'), 1)
  summary.exec('UPDATE conversation_summaries SET not_fully_idle=1')
  assert.equal(await update(6, 1700000002), 1)
  await f.history.watch(f.record, t.signal)
  summary.exec('UPDATE conversation_summaries SET not_fully_idle=0')
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
  assert.deepEqual(f.record.snapshot.acpManagement.tasks, [])
  assert.equal(await update(2, 1700000002), 1)
  assert.equal(f.record.snapshot.status, 'running')
})

test('agy 定时器的启动行在退出后仍为 RUNNING，只读任务按同一步骤的实际状态撤下', async t => {
  const f = await terminal(t)
  const { record, history, transport } = f
  const args = { DurationSeconds: 30, Prompt: 'private reminder' }
  await writeFile(f.full, scheduled(args))
  await history.read(record)
  assert.deepEqual(record.snapshot.acpManagement.tasks, [])
  const root = join(transport.antigravityHome, 'conversations')
  await mkdir(root)
  using db = new DatabaseSync(join(root, sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
  const save = db.prepare('INSERT OR REPLACE INTO steps VALUES (2, 132, ?, ?)')
  const update = async (status, time) => {
    save.run(status, protobuf.Writer.create().uint32(10).fork().uint32(8).uint64(time).ldelim().finish())
    await history.read(record)
    return record.snapshot.acpManagement.tasks
  }
  assert.deepEqual(await update(2, 1700000001), [])
  assert.deepEqual(await update(2, 1700000002), [
    { kind: 'task', id: sessionId + '/task-2', command: 'schedule 30s', canStop: false, scheduled: true },
  ])
  assert.equal(record.snapshot.info.running, false)
  assert.equal(record.snapshot.agyProgress.kind, 'scheduled')
  await appendFile(f.full, notification(4, sessionId + '/task-2', 'private reminder'))
  await history.read(record)
  assert.equal(record.snapshot.info.running, true)
  assert.equal(record.snapshot.agyProgress, undefined)
  assert.deepEqual(await update(3, 1700000002), [])
  assert.equal(record.snapshot.status, 'running')
  await appendFile(f.full, step(5, 'PLANNER_RESPONSE', 'done'))
  await history.read(record)
  assert.equal(record.snapshot.status, 'idle')
})

test('agy 守护计划在原生 end_turn 后不阻塞本轮，丢失回执时不擅自结束', async t => {
  const f = await online(t)
  const { record, requests, send } = f
  const db = await steps(t, f)
  const args = { ...cron, IsDaemon: true }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('start')
  db.input(0, 'start')
  db.reply(3, 'registered')
  record.update({ ...tool('schedule'), rawInput: args })
  record.update(chunk('agent', 'registered'))
  await writeFile(f.full, scheduled(args))
  await f.history.read(record)
  record.update(boundary)
  t.mock.timers.tick(10_000)
  assert.equal(record.running, true)
  requests[0].resolve(success)
  await tick()
  assert.equal(record.running, false)
  assert.equal(ends(record).length, 1)
})

test('终端转入 ACP 时保留已核对的空回复失败，重放给出真实回答时以回答为准', async t => {
  for (const answer of ['\n', 'real text']) {
    const f = await terminal(t, method => {
      if (method === 'session/load') {
        f.record.update(chunk('user', 'go'))
        f.record.update(chunk('agent', answer))
      }
      return {}
    })
    await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', '\n'))
    await f.history.read(f.record)
    await f.history.use(f.record, t.signal, () => {})
    const end = events(f.record).at(-1).data.reason
    if (answer.trim()) assert.equal(end.kind, 'completed')
    else assert.equal(end.error.code, 'EMPTY_RESPONSE')
  }
})

test('外部终端无进展时仅给等待提示，完成或离开页面即撤销计时', async t => {
  const f = await terminal(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = new AbortController()
  await writeFile(f.full, input(0, 'go'))
  await f.history.watch(f.record, page.signal)
  t.mock.timers.tick(60_000)
  assert.equal(f.record.snapshot.agyProgress.kind, 'waiting')
  assert.equal(f.record.snapshot.status, 'running')
  assert.equal(f.record.busy, false)
  await appendFile(f.full, step(1, 'PLANNER_RESPONSE', 'ok'))
  await f.history.read(f.record)
  assert.equal(f.record.snapshot.agyProgress, undefined)
  assert.equal(f.record.snapshot.status, 'idle')
  page.abort()
  await appendFile(f.full, input(2, 'later'))
  const next = new AbortController()
  await f.history.watch(f.record, next.signal)
  next.abort()
  const revision = f.record.revision
  t.mock.timers.tick(60_000)
  assert.equal(f.record.revision, revision)
})

test('agy 只读步骤库与日志不一致时不抢发队列，摘要纠正后才按新证据结算', async t => {
  const f = await online(t)
  const { record, send, requests } = f
  const db = await steps(t, f)
  using summary = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  summary.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT, not_fully_idle INTEGER)')
  const idle = summary.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, 2, 'CASCADE_RUN_STATUS_IDLE', ?)")
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await send('first')
  await send('second')
  db.input(0, 'first')
  db.reply(1, 'answer')
  record.update(chunk('agent', 'answer'))
  const check = async (answer, busy) => {
    idle.run(sessionId, busy)
    await writeFile(f.full, input(0, 'first') + step(1, 'PLANNER_RESPONSE', answer))
    await f.history.read(record)
    record.update(boundary)
    t.mock.timers.tick(10_000)
  }
  await check('stale', 0)
  assert.equal(requests.length, 1)
  await check('answer', 1)
  assert.equal(requests.length, 1)
  await check('answer', 0)
  assert.equal(requests.length, 2)
})

test('停止已返回主回执的后台轮次时不等不存在的回执，不恢复排队或误发插话', { timeout: 5000 }, async t => {
  const f = await online(t)
  const { record, requests, send } = f
  await send('go')
  await send('later')
  record.update(tool())
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2))
  requests[0].resolve(success)
  await untilLog(record, () => record.snapshot.acpManagement.tasks.length > 0)
  await record.cancel()
  assert.equal(record.snapshot.status, 'idle')
  assert.equal(record.info.running, false)
  assert.equal(record.snapshot.queuePaused, true)
  assert.equal(record.snapshot.agyProgress, undefined)
  assert.equal(ends(record)[0].stopReason, 'cancelled')
  assert.equal(requests.length, 1)
  assert.equal(f.calls.filter(([method]) => method === 'session/cancel').length, 1)
})

test('原生命令通知与 ACP 收尾乱序时不漏最终回复，落盘输出替代任务状态而不复制命令', { timeout: 4000 }, async t => {
  const f = await online(t)
  const { record, requests, send } = f
  await send('go')
  record.update(tool())
  record.update(chunk('agent', 'waiting'))
  const start = input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2) + step(3, 'PLANNER_RESPONSE', 'waiting')
  await writeFile(f.full, start)
  await f.history.read(record)
  const id = sessionId + '/task-2'
  assert.equal(record.snapshot.acpManagement.tasks[0].id, id)
  record.update(chunk('agent', '\n\nconclusion'))
  await appendFile(f.full, notification(4, id, 'Task id "' + id + '" finished with result:\nDuration: 1s\nCommand exited with code 1.\nprivate'))
  await f.history.read(record)
  requests[0].resolve(success)
  await tick()
  assert.equal(record.running, true)
  await appendFile(f.full, step(5, 'PLANNER_RESPONSE', 'conclusion'))
  await untilLog(record, () => !record.running)
  const project = events(record)
  assert.equal(project.filter(e => e.type === 'tool/call').length, 1)
  const result = project.filter(e => e.type === 'tool/result')
  assert.equal(result.length, 1)
  assert.equal(result[0].data.message.isError, true)
  assert.doesNotMatch(JSON.stringify(record.snapshot), /private/)
  assert.equal(ends(record).length, 1)
})

test('重写撤回错误的后台归属，ACP 已有的工具结果保持不变', async t => {
  const f = await online(t)
  const { record, send } = f
  await send('go')
  record.update(tool())
  const data = input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2)
  await writeFile(f.full, data)
  await f.history.read(record)
  assert.equal(record.snapshot.acpManagement.tasks.length, 1)
  await writeFile(f.full, input(0, 'other') + step(1, 'PLANNER_RESPONSE', 'unrelated data'))
  await f.history.read(record)
  assert.equal(record.snapshot.acpManagement.tasks.length, 0)
  assert.equal(events(record).filter(e => e.type === 'tool/result').length, 0)
  record.update({ ...complete, rawOutput: 'native' })
  await writeFile(f.full, data)
  await f.history.read(record)
  const result = events(record).filter(e => e.type === 'tool/result')
  assert.equal(result.length, 1)
  assert.equal(result[0].data.message.content[0].text, 'native')
  assert.doesNotMatch(JSON.stringify(record.snapshot), /unrelated data/)
})

test('命令的真实退出码优先于仍标为 RUNNING 的启动步骤，不再阻塞后续投递', { timeout: 4000 }, async t => {
  const f = await online(t)
  const { record, requests, send } = f
  await send('go')
  await send('next')
  record.update(tool())
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2))
  await f.history.read(record)
  assert.equal(record.snapshot.acpManagement.tasks.length, 1)
  record.update({ ...complete, name: 'run_command', rawOutput: { exit_code: 0, output: 'ok' } })
  assert.equal(record.snapshot.acpManagement.tasks.length, 0)
  record.update(chunk('agent', 'all done'))
  requests[0].resolve(success)
  await untilLog(record, log => log.some(entry => entry.requestId === 'next'))
  assert.equal(requests.length, 2)
  assert.equal(ends(record).length, 1)
})

test('已有主回执时命令退出只更新工具，后台唤醒的最后一段才能领取队列', { timeout: 4000 }, async t => {
  const f = await online(t)
  const { record, requests, send } = f
  await send('go')
  await send('next')
  record.update(tool())
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'build' } }],
  }) + background(2))
  requests[0].resolve(success)
  await untilLog(record, () => record.snapshot.acpManagement.tasks.length > 0)
  record.update({ ...complete, name: 'run_command', rawOutput: { exit_code: 0, output: 'ok' } })
  assert.equal(record.snapshot.agyProgress.kind, 'finishing')
  assert.equal(requests.length, 1)
  record.update(chunk('agent', 'reply'))
  assert.equal(requests.length, 1)
  record.update(boundary)
  assert.equal(requests.length, 2)
})
