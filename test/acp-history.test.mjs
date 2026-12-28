import assert from 'node:assert/strict'
import { appendFile, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import protobuf from 'protobufjs'
import { test } from 'node:test'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { AcpSession } from '../src/host/acp/session.mjs'
import { cwd, sessionId, info, chunk, fixture, terminal, step, input, untilLog, background, notification } from './support/acp-history.mjs'
import { antigravityHome } from '../src/host/acp/antigravity-history.mjs'
import { watchAntigravitySubagents } from '../src/host/acp/antigravity-subagents.mjs'
import { grokAcpTimings } from '../src/host/acp/grok/acp-timing.mjs'
import { stepEntry, userEntry } from '../src/host/acp/grok/projection.mjs'
import { attachAcpHistory, searchAcpMessages } from '../src/client/native-acp/history.js'
import { createAcpEventProjector, projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpProjections, createAcpProjections } from '../src/client/native-acp/projections.js'
import { acpContextTimeline } from '../src/client/native-chat/context-timeline.js'
import { acpHistoryTurns } from '../src/shared/acp-history.js'

const claude = { sessionRead: true, sessionCapabilities: { list: {}, fork: {}, title: {}, delete: {} },
  air: ['sessionIndex', 'sessionTranscriptText', 'sessionArchive', 'sessionRewind', 'sessionListSubscribe'] }
function meteredHistory(snapshot) {
  const { log, status, capabilities } = snapshot
  const turns = acpHistoryTurns(log)
  const events = createAcpEventProjector('custom', cwd, capabilities)(log, 0, status, new Map(), turns)
  const metrics = createAcpProjections()(snapshot, undefined, 0, turns, events)
  return { ...metrics, events, timeline: acpContextTimeline(events, metrics.acpCalls) }
}

test('agy 完整和简版日志按原生响应计量，压缩只计一次，改写撤回旧用量', async t => {
  const f = await terminal(t)
  const bill = (input_tokens, cache_read_tokens, output_tokens) => ({ input_tokens, cache_read_tokens, output_tokens })
  const data = input(0, 'question') + step(1, 'PLANNER_RESPONSE', 'read both', {
    ...bill(100, 0, 12), thinking: 'internal', tool_calls: [{ name: 'read_file' }, { name: 'list_dir' }],
  }) + step(2, 'GENERIC', 'first') + step(3, 'GENERIC', 'second')
    + step(4, 'CHECKPOINT', 'hidden summary', bill(40, 100, 20))
    + step(5, 'PLANNER_RESPONSE', 'response', bill(60, 0, 8))
  for (const path of [f.file, f.full]) {
    await writeFile(path, data)
    await f.history.read(f.record, t.signal)
    const { acpCalls, codexStats, tokenUsage, contextPressure, timeline, events } = meteredHistory(f.record.snapshot)
    assert.equal(codexStats.calls, 3)
    assert.equal(codexStats.latestInput, 60)
    assert.equal(contextPressure, undefined)
    assert.equal(tokenUsage.totalTokens, 340)
    assert.equal(tokenUsage.cacheReadTokens, 100)
    assert.equal(codexStats.byTurn.get('1').usage.totalTokens, tokenUsage.totalTokens)
    const [first, compact, last] = acpCalls.get('1')
    assert.deepEqual(first.tools.map(tool => tool.id), events.filter(row => row.event.type === 'tool/call').map(row => row.event.data.callId))
    assert.ok(compact.compaction)
    assert.equal(last.messageId, events.findLast(row => row.event.type === 'assistant/message').event.data.message.id)
    assert.deepEqual(timeline.requests.map(row => row.prompt), [100, 140, 60])
    assert.equal(timeline.events.length, 1)
    assert.ok(timeline.requests[1].seq < timeline.events[0].seq && timeline.events[0].seq < timeline.requests[2].seq)
    assert.equal(timeline.toolCalls, 2)
    assert.equal(timeline.requests[0].assistant, 0)
    assert.ok(timeline.requests[1].tool > 0)
    assert.equal(timeline.requests[2].tool, 0)
    assert.deepEqual(timeline.nodes.map(node => node.text), ['response'])
    assert.doesNotMatch(JSON.stringify(timeline), /internal|hidden summary|private/)
    assert.doesNotMatch(JSON.stringify(f.record.snapshot.agyCalls), /question|read both|internal|response|hidden summary/)
  }
  await writeFile(f.full, input(0, 'new branch'))
  await f.history.read(f.record, t.signal)
  assert.equal(meteredHistory(f.record.snapshot).tokenUsage, undefined)
  assert.equal(f.record.snapshot.agyCalls, undefined)
})

test('agy 历史使用首个原生请求的首 Token 和最后一次回复的完成时间，忽略错配和迟到前的空值', async t => {
  const f = await terminal(t)
  const folder = join(f.transport.antigravityHome, 'conversations')
  await mkdir(folder)
  using db = new DatabaseSync(join(folder, sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
    + 'CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)')
  const writer = () => protobuf.Writer.create()
  const time = (s, nanos = 0) => writer().uint32(8).int64(s).uint32(16).int32(nanos).finish()
  const save = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
  const start = 1_700_000_000
  save.run(0, 14, writer().uint32(10).bytes(time(start, 250_000_000)).finish())
  for (const [index, end] of [[1, 2], [3, 6]]) {
    save.run(index, 15, writer().uint32(10).bytes(time(start + index)).uint32(66).bytes(time(start + end))
      .uint32(74).fork().uint32(16).uint64(20).uint32(24).uint64(10)
      .uint32(72).uint64(3).uint32(80).uint64(index === 1 ? 7 : 9).ldelim()
      .uint32(98).string('run').uint32(162).fork().uint32(16).uint32(index).ldelim().finish())
  }
  const generation = id => writer().uint32(10).fork().uint32(90).bytes(time(0, 500_000_000)).ldelim()
    .uint32(16).uint32(1).uint32(34).string(id).finish()
  const publish = db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (0, ?)')
  publish.run(generation('unrelated'))
  const usage = { model: 'gemini-high', input_tokens: 20, output_tokens: 10 }
  const first = input(0, 'question') + step(1, 'PLANNER_RESPONSE', 'read', { ...usage, tool_calls: [{ name: 'read_file' }] })
  await writeFile(f.full, first)
  await f.history.read(f.record, t.signal)
  assert.equal(meteredHistory(f.record.snapshot).codexStats.timedTurns, 0)
  await appendFile(f.full, step(2, 'GENERIC', 'result') + step(3, 'PLANNER_RESPONSE', 'finished', usage))
  await f.history.read(f.record, t.signal)
  const before = meteredHistory(f.record.snapshot)
  assert.equal(before.codexStats.ttftTurns, 0)
  assert.equal(before.codexStats.durationMs, 5750)
  publish.run(generation('run'))
  await f.history.read(f.record, t.signal, false, false)
  const result = meteredHistory(f.record.snapshot)
  assert.equal(result.codexStats.ttftMs, 1250)
  assert.equal(result.codexStats.ttftTurns, 1)
  assert.equal(result.codexStats.timedTokens, 20)
  assert.equal(result.codexStats.timedMs, 5750)
  const [call, answer] = result.acpCalls.get('1')
  assert.equal(call.callMs, 1000)
  assert.equal(call.toolCount, 1)
  assert.equal(call.usage.reasoningTokens, 3)
  assert.equal(answer.usage.reasoningTokens, undefined)
  assert.equal(result.tokenUsage.reasoningTokens, undefined)
  assert.equal(result.codexStats.byTurn.get('1').replyStep, 3)
  assert.deepEqual(result.codexTurnEnvironments.get('1'), { cwd, model: 'gemini-high' })
  assert.doesNotMatch(JSON.stringify(f.record.snapshot.agyCalls), /execution|unrelated|question|finished|run/)
  await writeFile(f.full, input(0, 'new') + step(1, 'PLANNER_RESPONSE', 'changed',
    { ...usage, created_at: new Date((start + 5) * 1000).toISOString() }))
  await f.history.read(f.record, t.signal)
  assert.equal(meteredHistory(f.record.snapshot).codexStats.ttftTurns, 0)
  assert.equal(meteredHistory(f.record.snapshot).codexStats.timedTurns, 0)
})

test('agy 整会话分叉不把本机步骤号当作分支锚点，终端占用时不写入', async t => {
  const f = await terminal(t, method => {
    assert.equal(method, 'session/fork')
    assert.equal(f.history.writing(sessionId), true, '分叉尚未返回时 Hub 不能占用原会话')
    return { sessionId: 'branch' }
  })
  const caps = await f.transport.ready
  caps.sessionCapabilities.fork = {}
  await writeFile(f.full, input(0, 'prompt') + step(1, 'PLANNER_RESPONSE', 'answer'))
  await f.history.read(f.record, t.signal)
  assert.equal(acpHistoryTurns(f.record.snapshot.log, caps)[0].fork, undefined)
  await assert.rejects(f.act('fork', { turn: 0, turnCount: 1, anchor: { messageId: '1' } }), /历史已变化/)
  if (process.platform !== 'win32') {
    const lock = await open(f.lock, 'w')
    try {
      await tryLockExclusive(lock.fd)
      await assert.rejects(f.act('fork'), /终端正在使用/)
    } finally { await lock.close() }
  }
  assert.equal(f.calls.length, 0)
  assert.equal((await f.act('fork')).session.sessionId, 'branch')
  assert.equal(f.history.writing(sessionId), false)
  assert.deepEqual(f.calls, [['session/fork', { sessionId, cwd, mcpServers: [] }]])
})

test('agy 在线续聊只接收匹配输入的计量，迟到日志替换回执，不重复增加轮次或覆盖聊天', async t => {
  const f = await terminal(t, method => {
    if (method === 'session/load') {
      f.record.update(chunk('user', 'first'))
      f.record.update(chunk('agent', 'old answer'))
      return {}
    }
    if (method === 'session/prompt') {
      f.record.update(chunk('agent', 'new answer'))
      return { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 4, totalTokens: 124 } }
    }
    throw new Error(method)
  })
  const previous = input(0, 'first') + step(1, 'PLANNER_RESPONSE', 'old answer',
    { input_tokens: 80, output_tokens: 5, cache_read_tokens: 0 })
  await writeFile(f.full, previous)
  await f.history.read(f.record, t.signal)
  await f.history.use(f.record, t.signal, () => f.record.prompt('request', [{ type: 'text', text: 'second' }]))
  await new Promise(resolve => setImmediate(resolve))
  const before = f.record.snapshot
  assert.equal(meteredHistory(before).tokenUsage.totalTokens, 209)
  const response = step(3, 'PLANNER_RESPONSE', 'new answer', { input_tokens: 40, output_tokens: 4, cache_read_tokens: 80 })
  for (const text of ['different', 'second']) {
    await writeFile(f.full, previous + input(2, text) + response)
    await f.history.read(f.record, t.signal)
    const after = f.record.snapshot
    assert.equal(after.log, before.log)
    assert.equal(after.status, 'idle')
    const { tokenUsage, codexStats, timeline } = meteredHistory(after)
    assert.equal(tokenUsage.totalTokens, 209)
    assert.equal(codexStats.byTurn.size, 2)
    assert.equal(codexStats.calls, text === 'second' ? 2 : 1)
    assert.equal(timeline.requests.length, codexStats.calls)
    if (text === 'second') assert.equal(tokenUsage.cacheReadTokens, 80)
  }
})

test('agy 外部历史按文件事件跟进三轮输入、半行和替换，重连补读，保留已发布前缀', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  const first = input(0, 'first') + step(1, 'PLANNER_RESPONSE', 'one', { model: 'test' })
  await writeFile(f.file, first)
  const left = new AbortController()
  const right = new AbortController()
  await Promise.all([f.history.watch(f.record, left.signal), f.history.watch(f.record, right.signal)])
  const original = f.record.snapshot.log
  assert.equal(original.length, 2)
  assert.equal(original[0].update.content.text, 'first')
  assert.equal(original[1].time, 1700000001000)
  assert.equal(f.record.transport, undefined)
  left.abort()
  const next = input(2, 'second') + step(3, 'PLANNER_RESPONSE', 'two')
  await appendFile(f.file, next.slice(0, -12))
  await untilLog(f.record, log => log.length === 3)
  assert.equal(f.record.snapshot.log[1], original[1])
  await appendFile(f.file, next.slice(-12))
  await untilLog(f.record, log => log.length === 4)
  const last = input(4, 'third') + step(5, 'SYSTEM_MESSAGE', 'private') + step(6, 'PLANNER_RESPONSE', 'three')
  await writeFile(f.full + '.tmp', first + next + last)
  await rename(f.full + '.tmp', f.full)
  await untilLog(f.record, log => log.at(-1)?.update.content?.text === 'three')
  const { log } = f.record.snapshot
  assert.deepEqual(acpHistoryTurns(log).map(turn => turn.content[0].text), ['first', 'second', 'third'])
  assert.doesNotMatch(JSON.stringify(log), /private/)
  assert.equal(log[0], original[0])
  await writeFile(f.full, input(0, 'replaced'))
  await untilLog(f.record, entries => entries.length === 1)
  assert.notEqual(f.record.snapshot.log[0], log[0])
  right.abort()
  await appendFile(f.full, step(1, 'PLANNER_RESPONSE', 'new'))
  await f.history.watch(f.record, t.signal)
  assert.equal(f.record.snapshot.log.at(-1).update.content.text, 'new')
  assert.deepEqual(f.calls, [])
})

test('agy 优先完整日志，跨批次配对多个工具，错误和正文进入既有 DSH 投影', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  await writeFile(f.file, input(0, 'short'))
  await writeFile(f.full, input(0, 'full') + step(1, 'PLANNER_RESPONSE', undefined, {
    thinking: 'think', tool_calls: [{ name: 'read_file', args: { Path: '/a' } }, { name: 'run_command', args: { CommandLine: 'cmd' } }],
  }))
  await f.history.watch(f.record, t.signal)
  assert.equal(f.record.snapshot.log.length, 4)
  await appendFile(f.full, step(2, 'GENERIC', 'contents') + step(3, 'GENERIC', 'failure', { status: 'ERROR' })
    + step(4, 'PLANNER_RESPONSE', 'done'))
  await untilLog(f.record, log => log.length === 7)
  const { log, capabilities } = f.record.snapshot
  const project = createAcpEventProjector('custom-id', cwd, capabilities)
  const events = project(log, 0, 'idle', new Map(), acpHistoryTurns(log)).map(row => row.event)
  assert.equal(events.find(e => e.type === 'user/message').data.content[0].text, 'full')
  const calls = events.filter(e => e.type === 'tool/call').map(e => e.data)
  const results = events.filter(e => e.type === 'tool/result').map(e => e.data.message)
  assert.deepEqual(calls.map(c => c.name), ['read', 'bash'])
  assert.deepEqual(calls.map(c => JSON.parse(c.arguments)), [{ file_path: '/a' }, { command: 'cmd', description: 'cmd' }])
  assert.deepEqual(results.map(r => r.toolCallId), calls.map(c => c.callId))
  assert.deepEqual(results.map(r => [r.isError, r.content[0].text]), [[false, 'contents'], [true, 'failure']])
  assert.deepEqual(events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0]),
    [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'done' }])
})

test('agy 终端问题只读，跨批回执按题号配对，转入 ACP 重放后仍能查看回答', { timeout: 5000 }, async t => {
  const questions = [
    { question: '环境？', options: ['(Recommended) 测试', '正式'], is_multi_select: false },
    { question: '环境？', options: ['甲', '乙', '丙'], is_multi_select: true },
    { question: '说明？', options: ['是', '否'] },
    { question: '跳过？', options: ['一', '二'] },
  ]
  const f = await terminal(t, method => {
    assert.equal(method, 'session/load')
    f.record.update(chunk('user', 'first'))
    f.record.update({ sessionUpdate: 'tool_call', toolCallId: 'uuid', name: 'ask_question', title: 'Run ask_question',
      status: 'completed', rawInput: { questions } })
    return {}
  })
  const start = input(0, 'first') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'ask_question', args: { questions } }],
  })
  await writeFile(f.full, start)
  await f.history.watch(f.record, t.signal)
  const project = createAcpEventProjector('agy', cwd)
  const pending = f.record.snapshot
  const before = project(pending.log, 0, pending.status, new Map(), acpHistoryTurns(pending.log))
  assert.deepEqual(pending.permissions, [])
  const preview = before.find(row => row.event.type === 'assistant/message').event.data.message.content[0].text
  assert.match(preview, /环境？/)
  assert.match(preview, /- \(Recommended\) 测试\n- 正式/)
  assert.ok(!before.some(row => row.event.type === 'tool/result'))
  await appendFile(f.full, step(2, 'GENERIC', 'Created At: start\nCompleted At: end\nDuration: 2m0s\n'
    + 'A1: (Recommended) 测试\nA2: 甲, 丙\nA3: 第一行\n第二行\nA4: User Skipped') + step(3, 'PLANNER_RESPONSE', 'done'))
  await untilLog(f.record, log => log.length === 4)
  const { log, status } = f.record.snapshot
  const entries = project(log, pending.log.length, status, new Map(), acpHistoryTurns(log))
  assert.deepEqual(entries, projectAcpEvents(log, status, 'agy'))
  function check(rows) {
    const calls = rows.filter(row => row.event.type === 'tool/call')
    assert.equal(calls.length, 1)
    const { callId, name, arguments: args } = calls[0].event.data
    assert.equal(name, 'ask_user_question')
    assert.deepEqual(JSON.parse(args).questions[1], { id: 'q2', question: '环境？',
      options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }], multi_select: true })
    const result = rows.find(row => row.event.type === 'tool/result').event.data.message
    assert.equal(result.source.callId, callId)
    assert.deepEqual(JSON.parse(result.content[0].text).answers, [
      { id: 'q1', selected: ['(Recommended) 测试'] }, { id: 'q2', selected: ['甲', '丙'] },
      { id: 'q3', selected: [], custom: '第一行\n第二行' }, { id: 'q4', selected: [] },
    ])
  }
  check(entries)
  await f.history.use(f.record, t.signal, () => {})
  check(projectAcpEvents(f.record.snapshot.log, 'idle', 'agy'))
  assert.deepEqual(f.record.snapshot.permissions, [])
})

test('agy 简版问题保留无法拆分的多选原文，截断、取消与错误题号保留工具记录', async t => {
  const f = await terminal(t)
  const questions = JSON.stringify([{ question: '选择？', options: ['A, B', 'C'], is_multi_select: true }])
  const args = [questions, questions.slice(0, -1), questions, questions, questions]
  await writeFile(f.file, input(0, 'first') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: args.map(questions => ({ name: 'ask_question', args: { questions } })),
  }) + step(2, 'GENERIC', 'A1: A, B, C') + step(3, 'GENERIC', 'A1: C') + step(4, 'GENERIC', 'A2: C')
    + step(5, 'GENERIC', 'A1: C\nA1: C') + step(6, 'GENERIC', 'A1: C', { status: 'CANCELED' }))
  await f.history.watch(f.record, t.signal)
  const events = projectAcpEvents(f.record.snapshot.log, 'idle', 'agy').map(entry => entry.event)
  const names = events.filter(e => e.type === 'tool/call').map(e => e.data.name)
  assert.deepEqual(names, ['ask_user_question', 'ask_question', 'ask_question', 'ask_question', 'ask_question'])
  const results = events.filter(e => e.type === 'tool/result').map(e => e.data.message)
  assert.deepEqual(JSON.parse(results[0].content[0].text).answers, [{ id: 'q1', selected: [], custom: 'A, B, C' }])
  assert.equal(results[2].content[0].text, 'A2: C')
  assert.equal(results.at(-1).isError, true)
})

test('agy 完整和简版历史还原同一组工具，截断的参数不会生成虚假差异或可复制命令', async t => {
  const f = await terminal(t)
  const calls = [
    { name: 'run_command', args: { CommandLine: 'echo "hello"', toolSummary: '检查输出' } },
    { name: 'read_file', args: { Path: 'file.txt', StartLine: 3, EndLine: 4 } },
    { name: 'edit_file', args: { Path: 'file.txt', Edits: [{ Target: 'a', Replacement: '' }, { Target: 'b', Replacement: 'c' }] } },
  ]
  const transcript = tools => input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, { tool_calls: tools })
    + step(2, 'GENERIC', 'Created At: start\nCompleted At: end\nDuration: 1s\nCommand exited with code 2.\n\nCommand output:\nhello')
    + step(3, 'GENERIC', 'Showing lines 3-4 of 7\n3: third\n4: fourth')
    + step(4, 'GENERIC', 'Applied 2 edits (2 replacements) in file.txt (+1/-2 lines).')
  async function read(file, tools) {
    await writeFile(file, transcript(tools))
    await f.history.read(f.record, t.signal)
    const { log, capabilities, status } = f.record.snapshot
    const project = createAcpEventProjector('custom-id', cwd, capabilities)
    return project(log, 0, status, new Map(), acpHistoryTurns(log)).filter(row => row.event.type.startsWith('tool/'))
      .map(row => row.event.data)
  }
  const encoded = calls.map(({ name, args }) => ({ name,
    args: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])) }))
  const compact = await read(f.file, encoded)
  const [command, exit, file, lines, edit, changed] = compact
  assert.deepEqual([command.name, file.name, edit.name], ['bash', 'read', 'edit'])
  assert.deepEqual(JSON.parse(command.arguments), { command: 'echo "hello"', description: '检查输出' })
  assert.equal(exit.message.content[0].text, 'hello\n[exit code: 2]')
  assert.equal(exit.message.isError, false)
  const path = cwd + '/file.txt'
  assert.deepEqual(JSON.parse(file.arguments), { file_path: path, offset: 3, limit: 2 })
  assert.deepEqual(lines.meta.lines, [{ number: 3, text: 'third' }, { number: 4, text: 'fourth' }])
  assert.deepEqual(changed.meta.diffs, [{ path, oldText: 'a', newText: '' }, { path, oldText: 'b', newText: 'c' }])
  encoded[0].args.CommandLine = '"echo <truncated 20 bytes>'
  encoded[2].args.Edits = '[{"Target": <truncated 20 bytes>'
  const truncated = await read(f.file, encoded)
  assert.equal(truncated[0].name, 'run_command')
  assert.equal(truncated[5].meta, undefined)
  assert.equal(JSON.parse(truncated[4].arguments).Edits, encoded[2].args.Edits)
  assert.deepEqual(await read(f.full, calls), compact)
})

test('agy 简版的换行截断标记不能成为可复制命令或真实差异，后台通知仍关联原调用', async t => {
  const f = await terminal(t)
  const cut = '"echo first\n<truncated 165 bytes>'
  const command = { name: 'run_command', args: { CommandLine: cut, toolSummary: '"inspect"' } }
  const literal = 'echo <truncated 165 bytes>'
  const start = input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [command, command, { name: 'edit_file', args: { Path: '"a"', Target: '"old"', Replacement: cut } },
      { name: 'run_command', args: { CommandLine: JSON.stringify(literal) } }],
  }) + step(2, 'GENERIC', 'Command exited with code 0.') + background(3)
    + step(4, 'GENERIC', 'Made 1 replacement in a starting at line 2 (+1/-1 lines).')
    + step(5, 'GENERIC', 'Command exited with code 0.')
  await writeFile(f.file, start)
  const id = sessionId + '/task-3'
  for (const finished of [false, true]) {
    if (finished) await appendFile(f.file, notification(6, id, 'Task id "' + id + '" finished with result:\nDuration: 1s\nCommand exited with code 0.'))
    await f.history.read(f.record, t.signal)
    const { events } = meteredHistory(f.record.snapshot)
    const calls = events.filter(row => row.event.type === 'tool/call').map(row => row.event.data)
    assert.deepEqual(calls.map(call => call.name), ['run_command', 'run_command', 'edit', 'bash'])
    for (const call of calls.slice(0, 2)) assert.equal(JSON.parse(call.arguments).CommandLine, cut)
    assert.equal(JSON.parse(calls[3].arguments).command, literal)
    const results = events.filter(row => row.event.type === 'tool/result').map(row => row.event.data)
    assert.equal(results.length, 4)
    assert.equal(results[1].message.toolCallId, calls[1].callId)
    assert.equal(results[2].meta, undefined)
    assert.equal(f.record.snapshot.acpManagement.tasks.length, finished ? 0 : 1)
  }
})

test('agy 从启动回执和父会话记录关联工具摘要，任务结束仍可回看，历史改写后撤回', async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT)')
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(sessionId, 'root')
  const id = sessionId + '/task-2'
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'private command', toolSummary: 'Build bundle' } }],
  }) + background(2) + notification(3, id, 'Task id "' + id + '" finished with result:\nDuration: 1s\nCommand exited with code 0.'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(f.record.snapshot.agyToolLabels, { parentId: 'root', jobs: { [id]: 'Build bundle' } })
  db.exec('DELETE FROM conversation_summaries')
  await writeFile(f.full, input(0, 'replacement'))
  await f.history.read(f.record, t.signal)
  assert.equal(f.record.snapshot.agyToolLabels, undefined)
})

test('agy 只登记已知根会话的后代，保留停止的成员，子会话只读回放父级的多轮委派', async t => {
  const f = await terminal(t, method => {
    assert.equal(method, 'session/list')
    return { sessions: [info] }
  })
  const home = f.transport.antigravityHome
  using db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT,
    agent_name TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, last_modified_time TEXT, step_count INTEGER)`)
  const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?, ?,
    '2026-12-20 18:26:17.286802403+00:00', 5)`)
  insert.run('nested', 'first', 'tester', 1, 0)
  insert.run('first', sessionId, 'architect', 0, 1)
  insert.run('second', sessionId, 'envoy', 0, 0)
  insert.run('orphan', 'foreign', 'secret', 1, 0)
  insert.run('../outside', sessionId, 'secret', 1, 0)
  insert.run('loop', 'loop', 'secret', 1, 0)
  const members = join(home, 'brain', sessionId, '.system_generated', 'subagents')
  await mkdir(members)
  const descriptor = JSON.stringify({ conversationId: 'first', subagentDescriptor: { role: 'Gemini Architect' } })
  await writeFile(join(members, 'first.json'), descriptor)
  await writeFile(join(members, 'second.json'), descriptor)
  const list = () => f.history.list(f.transport, undefined, t.signal)
  const children = (await list()).filter(row => row.parentId)
  assert.deepEqual(children.map(row => [row.sessionId, row.parentId, row.title, row.running, row.cwd]).sort(), [
    ['first', sessionId, 'Gemini Architect', false, cwd], ['nested', 'first', 'tester', true, cwd], ['second', sessionId, 'envoy', false, cwd],
  ])
  assert.ok(Number.isFinite(Date.parse(children[0].updatedAt)))
  assert.equal(f.discovered.has('orphan'), false)
  const orphan = new AcpSession({ sessionId: 'orphan', cwd }, () => {})
  await assert.rejects(f.history.read(orphan, t.signal), { status: 404 })
  await assert.rejects(f.history.use(orphan, t.signal, () => assert.fail()), { status: 404 })
  const child = new AcpSession(f.discovered.get('first'), () => {})
  f.records.set('first', child)
  const logs = join(home, 'brain', 'first', '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript_full.jsonl'),
    notification(0, sessionId, 'Review\nfirst') + step(1, 'PLANNER_RESPONSE', 'First answer')
    + notification(2, 'foreign', 'private') + notification(3, sessionId, 'Second')
    + step(4, 'PLANNER_RESPONSE', 'Last answer'))
  await f.history.watch(child, t.signal)
  assert.equal(child.snapshot.status, 'idle')
  assert.equal(child.snapshot.acpManagement.attached, false)
  assert.doesNotMatch(JSON.stringify(child.snapshot.log), /SYSTEM_MESSAGE|private/)
  assert.deepEqual(acpHistoryTurns(child.snapshot.log).map(turn => turn.content[0].text), ['Review\nfirst', 'Second'])
  const events = projectAcpEvents(child.snapshot.log, 'idle', 'agy', new Map(), cwd, child.capabilities)
  const relays = events.filter(({ event }) => event.type === 'user/message')
  assert.deepEqual(relays.map(({ event }) => event.data.source.kind), ['agent-message', 'agent-message'])
  const claims = events.filter(({ event }) => event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn' && event.data.inserted.length)
  assert.deepEqual(claims.map(({ event }) => event.data.inserted[0].id), relays.map(({ event }) => event.data.id))
  assert.equal(events.filter(({ event }) => event.type === 'turn/end').length, 2)
  await assert.rejects(f.history.use(child, t.signal, () => assert.fail()), { status: 409 })
  await assert.rejects(f.act('delete', { sessionId: 'first' }), { status: 409 })
  const missing = new AcpSession(f.discovered.get('second'), () => {})
  f.records.set('second', missing)
  await assert.rejects(f.history.read(missing, t.signal), { status: 404 })
  assert.deepEqual(f.calls.map(([method]) => method), ['session/list'])
  db.exec("UPDATE conversation_summaries SET parent_conversation_id='foreign' WHERE conversation_id='first'")
  assert.deepEqual((await list()).map(row => row.sessionId), [sessionId, 'second'])
  await assert.rejects(f.history.read(child, t.signal), { status: 404 })
})

test('agy 摘要库通知新成员及停止，未回信就被终止的子级不阻塞主轮次', { timeout: 5000 }, async t => {
  const f = await terminal(t, () => ({ sessions: [info] }))
  const home = f.transport.antigravityHome
  using db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY,
    parent_conversation_id TEXT, status TEXT, killed INTEGER)`)
  let changed = Promise.withResolvers()
  watchAntigravitySubagents(home, f.controller.signal, () => changed.resolve())
  db.prepare("INSERT INTO conversation_summaries VALUES ('worker', ?, 'CASCADE_RUN_STATUS_RUNNING', 0)").run(sessionId)
  const list = async () => (await f.history.list(f.transport, undefined, t.signal)).find(row => row.sessionId === 'worker')
  await changed.promise
  assert.equal((await list()).running, true)
  await writeFile(f.full, input(0, 'Start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Worker' } }],
  }) + step(2, 'GENERIC', 'Created the following subagent:\n{"conversationId":"worker"}')
    + step(3, 'PLANNER_RESPONSE', 'Done'))
  await f.history.read(f.record)
  assert.deepEqual(f.record.snapshot.acpManagement.tasks.map(task => task.id), ['worker'])
  changed = Promise.withResolvers()
  db.exec("UPDATE conversation_summaries SET killed=1 WHERE conversation_id='worker'")
  await changed.promise
  assert.equal((await list()).running, false)
  await f.history.read(f.record)
  assert.deepEqual(f.record.snapshot.acpManagement.tasks, [])
  assert.equal(f.record.snapshot.status, 'idle')
})

test('agy 终端工具返回后保留未结束轮次，直到模型给出最终回复', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  const project = createAcpEventProjector('agy', cwd)
  let offset = 0
  const check = (status, ended) => {
    const view = f.record.snapshot
    assert.equal(view.status, status)
    const events = project(view.log, offset, status, new Map(), acpHistoryTurns(view.log))
    assert.deepEqual(events.filter(e => e.event.type === 'turn/end').map(e => e.event.data.turn), ended)
    offset = view.log.length
  }
  const write = async data => {
    await appendFile(f.full, data)
    await f.history.read(f.record, t.signal)
  }
  await write(input(0, 'previous') + step(1, 'PLANNER_RESPONSE', 'ok') + input(2, 'current'))
  check('running', [1])
  assert.equal(f.record.busy, false)
  await assert.rejects(f.record.cancel(), { status: 409 })
  await write(step(3, 'PLANNER_RESPONSE', 'checking', { tool_calls: [{ name: 'run_command' }, { name: 'read_file' }] }))
  check('running', [1])
  await write(step(4, 'GENERIC', 'started', { status: 'RUNNING' }) + step(5, 'GENERIC', 'failed', { status: 'ERROR' }))
  check('running', [1])
  const revision = f.record.revision
  await f.history.read(f.record, t.signal)
  assert.equal(f.record.revision, revision)
  await write(step(6, 'PLANNER_RESPONSE', undefined, { thinking: 'thinking', tool_calls: [{ name: 'run_command' }] })
    + step(7, 'GENERIC', 'ok'))
  check('running', [1])
  await write(step(8, 'PLANNER_RESPONSE', 'answer'))
  check('idle', [1, 2])
  assert.deepEqual(f.calls, [])
})

test('agy 过期的空闲摘要不能结束新轮次，同步到当前步骤的空闲信号可独立结束观察', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)')
  save.run(sessionId, 2, 'CASCADE_RUN_STATUS_IDLE')
  await writeFile(f.file, input(0, 'first') + step(1, 'PLANNER_RESPONSE', 'answer') + input(2, 'second')
    + step(3, 'PLANNER_RESPONSE', undefined, { tool_calls: [{ name: 'run_command' }] }) + step(4, 'GENERIC', 'ok'))
  await f.history.watch(f.record, t.signal)
  assert.equal(f.record.snapshot.status, 'running')
  const log = f.record.snapshot.log
  save.run(sessionId, 5, 'CASCADE_RUN_STATUS_IDLE')
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
  assert.equal(f.record.snapshot.log, log)
  await appendFile(f.file, input(5, 'third'))
  await untilLog(f.record, next => next.length > log.length)
  assert.equal(f.record.snapshot.status, 'running')
  await appendFile(f.file, step(6, 'PLANNER_RESPONSE', 'finished'))
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
  assert.equal(f.record.snapshot.log.at(-1).update.content.text, 'finished')
})

test('agy 并行步骤被中断时按取消时间结束，续聊和重放保留原轮次的停止状态', async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)')
  const created = '2026-12-17T23:13:45+08:00'
  const stopped = '2026-12-17T23:15:34+08:00'
  const cancelled = index => step(index, 'GENERIC', `Created At: ${created}\nCompleted At: ${stopped}\nStep was canceled`,
    { status: 'CANCELED', created_at: created })
  const project = createAcpEventProjector('agy', cwd)
  let offset = 0
  async function read(extra = '') {
    if (extra) await appendFile(f.full, extra)
    await f.history.read(f.record, t.signal)
    const { log, status } = f.record.snapshot
    const events = project(log, offset, status, new Map(), acpHistoryTurns(log))
    offset = log.length
    assert.deepEqual(events, projectAcpEvents(log, status, 'agy'))
    return events.map(row => row.event)
  }
  save.run(sessionId, 4, 'CASCADE_RUN_STATUS_RUNNING')
  const start = '2026-12-17T23:13:26+08:00'
  const open = await read(step(0, 'USER_INPUT', 'go', { created_at: start })
    + step(1, 'PLANNER_RESPONSE', undefined, { created_at: start,
      tool_calls: [{ name: 'read_file' }, { name: 'run_command' }, { name: 'run_command' }] })
    + step(2, 'GENERIC', 'ok', { created_at: created }) + cancelled(3))
  assert.ok(!open.some(event => event.type === 'turn/end'))
  save.run(sessionId, 5, 'CASCADE_RUN_STATUS_IDLE')
  const closed = await read(cancelled(4))
  const ends = events => events.filter(event => event.type === 'turn/end')
    .map(event => [event.data.turn, event.data.reason.kind, event.time])
  const expected = [[1, 'aborted', Date.parse(stopped)]]
  assert.deepEqual(ends(closed), expected)
  assert.deepEqual(closed.filter(event => event.type === 'tool/result' && event.data.message.isError)
    .map(event => event.time), [Date.parse(stopped), Date.parse(stopped)])
  const next = await read(step(5, 'USER_INPUT', 'continue', { created_at: '2026-12-17T23:17:55+08:00' }))
  assert.deepEqual(ends(next), expected)
  assert.equal(f.record.snapshot.status, 'running')
  const fresh = await terminal(t)
  await writeFile(fresh.full, await readFile(f.full))
  await fresh.history.read(fresh.record, t.signal)
  const { log, status } = fresh.record.snapshot
  assert.deepEqual(projectAcpEvents(log, status, 'agy').map(row => row.event), next)
})

test('agy 单个工具取消后运行摘要和模型回复可撤销临时停止状态', async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, 3, ?)')
  const reasons = () => {
    const { log, status } = f.record.snapshot
    return projectAcpEvents(log, status, 'agy').filter(row => row.event.type === 'turn/end')
      .map(row => row.event.data.reason.kind)
  }
  await writeFile(f.file, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, { tool_calls: [{ name: 'run_command' }] })
    + step(2, 'GENERIC', 'Step was canceled', { status: 'CANCELED' }))
  await f.history.read(f.record, t.signal)
  assert.equal(f.record.snapshot.log.at(-1).update.status, 'cancelled')
  assert.deepEqual(reasons(), [])
  save.run(sessionId, 'CASCADE_RUN_STATUS_IDLE')
  await f.history.read(f.record, t.signal)
  assert.deepEqual(reasons(), ['aborted'])
  assert.equal(f.record.snapshot.log.at(-1).time, 1700000002000)
  save.run(sessionId, 'CASCADE_RUN_STATUS_RUNNING')
  await f.history.read(f.record, t.signal)
  assert.deepEqual(reasons(), [])
  await appendFile(f.file, step(3, 'PLANNER_RESPONSE', 'done'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(reasons(), ['completed'])
})

test('agy 只把成功写入的步骤交给计划面板，保留并行进度，下一轮清空', async t => {
  const f = await terminal(t)
  const plan = (index, steps) => step(index, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'update_steps', args: { steps } }, { name: 'read_file' }],
  })
  const todos = () => acpProjections(f.record.snapshot).todos
  const steps = ['done', 'in_progress', 'in_progress', 'pending'].map((status, i) => ({ title: 'item ' + i, status }))
  await writeFile(f.full, input(0, 'go') + plan(1, steps))
  await f.history.read(f.record, t.signal)
  assert.equal(todos(), undefined)
  await appendFile(f.full, step(2, 'GENERIC', 'OK') + step(3, 'GENERIC', 'failed', { status: 'ERROR' }))
  await f.history.read(f.record, t.signal)
  const expected = steps.map(({ title, status }) => ({ content: title, status: status === 'done' ? 'completed' : status }))
  assert.deepEqual(todos(), expected)
  const planTool = projectAcpEvents(f.record.snapshot.log, 'running', 'agy').find(({ event }) => event.type === 'tool/call').event.data
  assert.equal(planTool.name, 'todo_write')
  assert.deepEqual(JSON.parse(planTool.arguments).todos, expected)
  await appendFile(f.full, plan(4, []) + step(5, 'GENERIC', 'failed', { status: 'ERROR' }) + step(6, 'GENERIC', 'ok')
    + step(7, 'PLANNER_RESPONSE', 'answer'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(todos(), expected)
  await appendFile(f.full, input(8, 'next'))
  await f.history.read(f.record, t.signal)
  assert.equal(todos(), undefined)
  const end = projectAcpEvents(f.record.snapshot.log, 'running', 'agy').find(({ event }) => event.type === 'turn/end')
  assert.equal(end.event.time, 1700000007000)
})

test('agy 简版日志把步骤存成 JSON 文本，截断的清单不会覆盖已生效的计划', async t => {
  const f = await terminal(t)
  const plan = (index, steps) => step(index, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'update_steps', args: { steps } }],
  }) + step(index + 1, 'GENERIC', 'ok')
  const steps = JSON.stringify([{ title: 'check', status: 'in_progress' }])
  await writeFile(f.file, input(0, 'go') + plan(1, steps) + plan(3, steps.slice(0, -2)) + step(5, 'PLANNER_RESPONSE', 'answer'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(acpProjections(f.record.snapshot).todos, [{ content: 'check', status: 'in_progress' }])
  assert.equal(f.record.snapshot.status, 'idle')
})

test('agy 后台任务跨过同一步空闲摘要、模型等待回复和超时提醒，完成后等待模型收尾', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT, not_fully_idle INTEGER)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)')
  const idle = 'CASCADE_RUN_STATUS_IDLE'
  save.run(sessionId, 4, idle, 0)
  const command = 'set -e\nrun voices'
  const id = sessionId + '/task-2'
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'run_command', args: { CommandLine: command } }, { name: 'write_file' }],
  }) + background(2) + step(3, 'GENERIC', 'ok'))
  await f.history.watch(f.record, t.signal)
  const checkRunning = () => {
    const { status, log, acpManagement } = f.record.snapshot
    assert.equal(status, 'running')
    assert.equal(projectAcpEvents(log, status, 'agy').some(({ event }) => event.type === 'turn/end'), false)
    assert.equal(acpManagement.attached, false)
    assert.deepEqual(acpManagement.tasks, [{ kind: 'task', id, command, canStop: false }])
    assert.equal(f.record.busy, false)
  }
  checkRunning()
  save.run(sessionId, 6, idle, 1)
  await appendFile(f.full, step(4, 'PLANNER_RESPONSE', 'waiting')
    + notification(5, id, 'Background command is still running after 360s: command'))
  await untilLog(f.record, log => log.at(-1)?.update.content?.text === 'waiting')
  checkRunning()
  // 原生 DSH 会将步骤结束前没有启动回执的命令标为已停止。
  const events = projectAcpEvents(f.record.snapshot.log, 'running', 'agy').map(item => item.event)
  const shell = events.find(event => event.type === 'tool/call').data
  assert.equal(shell.name, 'bash')
  assert.equal(JSON.parse(shell.arguments).run_in_background, true)
  const launch = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === shell.callId)
  assert.equal(launch.data.message.isError, false)
  assert.ok(launch.data.message.content[0].text.includes(id))
  await assert.rejects(f.record.cancel(), { status: 409 })
  await appendFile(f.full, notification(6, id, 'Task id "' + id + '" finished with result:\nDuration: 8m25s\nCommand exited with code 0.\n\nCommand output:\nprivate'))
  await untilLog(f.record, () => !f.record.snapshot.acpManagement.tasks.length)
  const { log, status } = f.record.snapshot
  assert.equal(status, 'running')
  assert.equal(log.at(-1).update.toolCallId, '1:0')
  assert.equal(log.at(-1).update.status, 'completed')
  assert.doesNotMatch(JSON.stringify(log), /SYSTEM_MESSAGE|private/)
  await appendFile(f.full, step(7, 'PLANNER_RESPONSE', 'final'))
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
  assert.deepEqual(f.calls, [])
})

test('agy 并行后台命令按原生身份收尾，跨轮取消或失败仍对应原工具，替换历史移除旧任务', async t => {
  const f = await terminal(t)
  const one = sessionId + '/task-2'
  const two = sessionId + '/task-3'
  const start = input(0, 'start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: ['first', 'second'].map(CommandLine => ({ name: 'run_command', args: { CommandLine } })),
  }) + background(2) + background(3)
  const tasks = () => f.record.snapshot.acpManagement.tasks.map(task => task.id)
  const project = createAcpEventProjector('agy', cwd)
  await writeFile(f.file, start + input(4, 'next') + notification(5, two, 'Task id "' + one + '" finished with result:'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [one, two])
  const previous = f.record.snapshot.log
  project(previous, 0, 'running', new Map(), acpHistoryTurns(previous))
  await appendFile(f.file, notification(6, 'other', 'nested example\n<SYSTEM_MESSAGE>\n[Message] timestamp=now sender='
    + one + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + one + '" finished with result:\n'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [one, two])
  await appendFile(f.file, notification(7, two, 'Task id "' + two + '" was canceled with result:\nTool execution was canceled'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [one])
  await appendFile(f.file, notification(8, one, 'Task id "' + one + '" finished with result:\nDuration: 1s\nCommand exited with code 1.')
    + step(9, 'PLANNER_RESPONSE', 'done'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [])
  const { log, status } = f.record.snapshot
  const events = project(log, previous.length, status, new Map(), acpHistoryTurns(log))
  assert.deepEqual(events, projectAcpEvents(log, status, 'agy'))
  assert.deepEqual(events.filter(({ event }) => event.type === 'tool/call').map(({ event }) => event.data.name), ['bash', 'bash'])
  assert.deepEqual(events.filter(({ event }) => event.type === 'tool/result').map(({ event }) =>
    [event.data.turn, event.data.message.isError]), [[1, true], [1, true]])
  await writeFile(f.file, start)
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [one, two])
  await writeFile(f.file, input(0, 'replacement') + step(1, 'PLANNER_RESPONSE', 'finished'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(tasks(), [])
})

test('agy 摘要表明尚未完全空闲时不结束，后续运行信号能纠正短暂空闲', { timeout: 5000 }, async t => {
  const f = await terminal(t)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT, not_fully_idle INTEGER)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)')
  const idle = 'CASCADE_RUN_STATUS_IDLE'
  save.run(sessionId, 1, idle, 1)
  await writeFile(f.file, input(0, 'go'))
  await f.history.watch(f.record, t.signal)
  assert.equal(f.record.snapshot.status, 'running')
  const log = f.record.snapshot.log
  save.run(sessionId, 1, idle, 0)
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
  save.run(sessionId, 1, 'CASCADE_RUN_STATUS_RUNNING', 1)
  await untilLog(f.record, () => f.record.snapshot.status === 'running')
  assert.equal(f.record.snapshot.log, log)
  save.run(sessionId, 2, idle, 1)
  await appendFile(f.file, step(1, 'PLANNER_RESPONSE', 'waiting'))
  await untilLog(f.record, entries => entries.length === 2)
  assert.equal(f.record.snapshot.status, 'running')
  save.run(sessionId, 2, idle, 0)
  await untilLog(f.record, () => f.record.snapshot.status === 'idle')
})

test('agy 已结束轮次的用时不随下一条输入到达而增长，重连重放与增量一致', async t => {
  const f = await terminal(t)
  const project = createAcpEventProjector('agy', cwd)
  const end = events => events.find(({ event }) => event.type === 'turn/end').event.time
  await writeFile(f.full, input(0, 'question') + step(1, 'PLANNER_RESPONSE', 'answer'))
  await f.history.read(f.record, t.signal)
  const first = f.record.snapshot
  const finished = end(project(first.log, 0, first.status, new Map(), acpHistoryTurns(first.log)))
  assert.equal(finished, first.log.at(-1).time)
  await appendFile(f.full, step(2, 'USER_INPUT', 'follow-up', { created_at: new Date(finished + 3600000).toISOString() }))
  await f.history.read(f.record, t.signal)
  const next = f.record.snapshot
  assert.equal(end(project(next.log, first.log.length, next.status, new Map(), acpHistoryTurns(next.log))), finished)
  assert.equal(end(projectAcpEvents(next.log, next.status, 'agy')), finished)
})

test('agy 终端持锁时阻止写入，释放后再接入 ACP，延迟落盘不能覆盖在线消息', {
  skip: process.platform === 'win32', timeout: 5000,
}, async t => {
  const sent = Promise.withResolvers()
  const f = await terminal(t, method => {
    if (method === 'session/load') { f.record.update(chunk('user', 'first')); return {} }
    if (method === 'session/prompt') return sent.promise
    throw new Error(method)
  })
  const lock = await open(f.lock, 'w')
  try {
    await tryLockExclusive(lock.fd)
    await writeFile(f.file, input(0, 'first'))
    await f.history.watch(f.record, t.signal)
    const submit = () => f.history.use(f.record, t.signal, () => f.record.prompt('web', prompt))
    await assert.rejects(submit(), error => error.status === 409)
    assert.deepEqual(f.calls, [])
  } finally { await lock.close() }
  await f.history.use(f.record, t.signal, () => f.record.prompt('web', prompt))
  await appendFile(f.file, input(1, 'question'))
  f.record.update(chunk('agent', 'response'))
  sent.resolve({ stopReason: 'end_turn' })
  await untilLog(f.record, log => log.at(-1)?.kind === 'done')
  await f.history.read(f.record, t.signal)
  const state = f.record.snapshot
  assert.deepEqual(acpHistoryTurns(state.log).map(turn => turn.content[0].text), ['first', 'question'])
  assert.deepEqual(state.acceptedRequestIds, ['web'])
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load', 'session/prompt'])
})

async function sharedServer(t, f) {
  const home = f.transport.antigravityHome
  await mkdir(join(home, 'daemon'))
  const lock = await open(join(home, 'daemon', 'cli-server.lock'), 'w')
  t.after(() => lock.close())
  await tryLockExclusive(lock.fd)
  return lock
}

test('agy 共享服务分离后仍在等审批，空摘要和已释放的终端锁不能放行 ACP', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await terminal(t, method => {
    if (method === 'session/load') f.record.update(chunk('user', 'go'))
    return {}
  })
  const home = f.transport.antigravityHome
  await sharedServer(t, f)
  await writeFile(f.lock, '')
  using summary = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summary.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT, not_fully_idle INTEGER)')
  summary.prepare('INSERT INTO conversation_summaries VALUES (?, 3, ?, 0)').run(sessionId, '')
  await mkdir(join(home, 'conversations'))
  using db = new DatabaseSync(join(home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);'
    + 'INSERT INTO steps VALUES (0, 14, 3), (1, 15, 3), (2, 132, 9)')
  await writeFile(f.full, input(0, 'go') + step(1, 'PLANNER_RESPONSE', undefined, { tool_calls: [{ name: 'run_command' }] }))
  const caps = await f.transport.ready
  caps.sessionCapabilities.fork = {}
  await f.history.read(f.record, t.signal)
  assert.equal(f.record.snapshot.status, 'running')
  assert.equal(f.record.snapshot.permissions.length, 0)
  const connect = () => f.history.use(f.record, t.signal, () => {})
  await assert.rejects(connect(), { status: 409 })
  // 同批另一工具已结束，检查最后一行会漏掉前一项审批。
  db.exec('INSERT INTO steps VALUES (3, 132, 3)')
  await assert.rejects(f.act('fork'), { status: 409 })
  assert.deepEqual(f.calls, [])
  db.exec('UPDATE steps SET status = 7 WHERE idx = 2')
  await connect()
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load'])
})

test('agy 共享服务生成时即使摘要被回写也不加载空会话，服务退出后旧步骤不再占用', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  const lock = await sharedServer(t, f)
  using summary = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summary.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT)')
  summary.prepare('INSERT INTO conversation_summaries VALUES (?, 1, ?)').run(sessionId, 'CASCADE_RUN_STATUS_IDLE')
  await mkdir(join(home, 'conversations'))
  using db = new DatabaseSync(join(home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);'
    + 'INSERT INTO steps VALUES (0, 14, 3), (1, 15, 8)')
  await f.history.read(f.record, t.signal)
  assert.deepEqual(f.calls, [])
  await assert.rejects(f.history.use(f.record, t.signal, () => {}), { status: 409 })
  await lock.close()
  await f.history.use(f.record, t.signal, () => {})
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load'])
})

test('agy 共享服务只保护对应会话的在途工作，不阻止本连接插话', {
  skip: process.platform === 'win32',
}, async t => {
  const result = Promise.withResolvers()
  const f = await terminal(t, method => method === 'session/prompt' ? result.promise : {})
  await sharedServer(t, f)
  using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER)')
  const save = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)')
  const send = (id, mode) => f.history.use(f.record, t.signal, () => f.record.prompt(id, prompt, mode))
  save.run(sessionId, 'CASCADE_RUN_STATUS_RUNNING', 0)
  await assert.rejects(send('blocked'), { status: 409 })
  save.run(sessionId, 'CASCADE_RUN_STATUS_IDLE', 1)
  await assert.rejects(send('background'), { status: 409 })
  assert.deepEqual(f.calls, [])
  save.run('other', 'CASCADE_RUN_STATUS_RUNNING', 1)
  save.run(sessionId, 'CASCADE_RUN_STATUS_IDLE', 0)
  await send('web')
  save.run(sessionId, 'CASCADE_RUN_STATUS_RUNNING', 1)
  await send('steer', 'steer')
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load', 'session/prompt', 'session/prompt'])
  result.resolve({ stopReason: 'cancelled' })
})

test('agy 终端早于日志打开，首行出现后补齐，终端重新接手时继续观察', {
  skip: process.platform === 'win32', timeout: 4000,
}, async t => {
  const f = await terminal(t, method => {
    if (method === 'session/load') f.record.update(chunk('user', 'first'))
    return {}
  })
  const lock = await open(f.lock, 'w')
  t.after(() => lock.close())
  await tryLockExclusive(lock.fd)
  await f.history.watch(f.record, t.signal)
  assert.deepEqual(f.calls, [])
  await writeFile(f.full, input(0, 'first'))
  await untilLog(f.record, log => log.length === 1)
  assert.equal(f.record.snapshot.log[0].update.content.text, 'first')
  const last = await open(f.lock, 'r')
  await lock.close()
  try {
    await f.history.use(f.record, t.signal, async () => {})
    await tryLockExclusive(last.fd)
    await appendFile(f.full, step(1, 'PLANNER_RESPONSE', 'answer') + input(2, 'second'))
    await untilLog(f.record, log => log.length === 3)
    assert.equal(f.record.snapshot.log.at(-1).update.content.text, 'second')
    await assert.rejects(f.history.use(f.record, t.signal, () => f.record.prompt('fail', prompt)), { status: 409 })
  } finally { await last.close() }
})

test('agy 同一文件变长也能识别旧步骤重写，目录以外的 ID 不能读取本机日志', async t => {
  const f = await terminal(t)
  await writeFile(f.full, input(0, 'A') + step(1, 'PLANNER_RESPONSE', 'x'.repeat(400)))
  await f.history.read(f.record, t.signal)
  assert.equal(f.record.snapshot.log[0].update.content.text, 'A')
  await writeFile(f.full, input(0, 'B') + step(1, 'PLANNER_RESPONSE', 'x'.repeat(400)) + input(2, 'C'))
  await f.history.read(f.record, t.signal)
  assert.deepEqual(acpHistoryTurns(f.record.snapshot.log).map(turn => turn.content[0].text), ['B', 'C'])
  f.discovered.clear()
  const unknown = new AcpSession(info, () => {})
  f.records.set(sessionId, unknown)
  await f.history.read(unknown, t.signal, true)
  assert.deepEqual(unknown.snapshot.log, [])
})

test('agy 读取来源配置的本地目录，兼容别名与独立数据目录', () => {
  const base = join(process.cwd(), 'home')
  const config = { command: '/some/agy', args: ['acp'], env: { HOME: base, USERPROFILE: base } }
  assert.equal(antigravityHome(config), join(base, '.gemini', 'antigravity-cli'))
  assert.equal(antigravityHome({ ...config, args: ['acp', '--gemini-dir=' + base, '--app_data_dir', 'custom'] }),
    join(base, 'custom'))
  assert.equal(antigravityHome({ ...config, command: 'another' }), undefined)
})

test('agy 写入前发现同进程只重放了旧会话，保留已读历史并拒绝投递', async t => {
  const f = await terminal(t, method => {
    if (method === 'session/load') f.record.update(chunk('user', 'first'))
    return {}
  })
  await writeFile(f.file, input(0, 'first') + step(1, 'PLANNER_RESPONSE', 'ok') + input(2, 'second'))
  await f.history.watch(f.record, t.signal)
  const previous = f.record.snapshot.log
  await assert.rejects(f.history.use(f.record, t.signal, () => f.record.prompt('new', prompt)), { status: 409 })
  assert.equal(f.record.snapshot.log, previous)
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load'])
})

test('只读游标在成功后提交，失败丢弃增量，失效后原子替换，v2 同游标也可清空标题', async () => {
  let step = 0
  const { history, record, calls } = fixture({ ...claude, v2: true }, (method, params, emit) => {
    assert.equal(method, '_session/read')
    switch (++step) {
      case 1:
        emit(chunk('user', 'first'))
        emit({ sessionUpdate: 'session_info_update', title: '旧标题' })
        return { cursorId: 'one' }
      case 2:
        emit(chunk('agent', 'stale'))
        throw new Error('retry')
      case 3:
        emit(chunk('agent', 'second'))
        return { cursorId: 'two' }
      case 4:
        emit({ sessionUpdate: 'session_info_update', title: null })
        return { cursorId: 'two' }
      case 5:
        throw Object.assign(new Error(), { code: -32602, data: { reason: 'invalid_cursor' } })
      case 6:
        emit(chunk('user', 'replaced'))
        return {}
    }
  })
  await history.read(record)
  assert.equal(record.info.title, '旧标题')
  await assert.rejects(history.read(record), /retry/u)
  await history.read(record)
  assert.deepEqual(record.snapshot.log.map(row => row.update.content.text), ['first', 'second'])
  await history.read(record)
  assert.equal(record.info.title, undefined)
  await history.read(record)
  assert.deepEqual(record.snapshot.log.map(row => row.update.content.text), ['replaced'])
  assert.deepEqual(calls.map(([, params]) => params.replayFrom.cursorId), [undefined, 'one', 'one', 'two', 'two', undefined])
  assert.equal(record.transport, undefined)
})

test('Grok 先请求尾部整轮再补齐前缀，重叠游标只追加一次，并校验重写后的分支', async () => {
  const envelope = (text, index) => ({ method: 'session/update', timestamp: 1700000000,
    params: { update: chunk('user', text, text, { promptIndex: index }) } })
  const rows = Array.from({ length: 35 }, (_, i) => envelope(String(i), i))
  const { history, record, calls } = fixture({ grok: true }, (method, { turnIndex, offset, limit }) => {
    if (method === '_x.ai/session/state') return { summary: { session_summary: 'Grok title' } }
    assert.equal(method, '_x.ai/session/updates')
    const updates = turnIndex ? rows.slice(-turnIndex) : rows.slice(offset, limit ? offset + limit : undefined)
    return { result: { totalCount: rows.length, promptStarts: rows.map((_, index) => index), updates } }
  })
  await history.read(record)
  assert.equal(record.snapshot.log.length, 35)
  assert.equal(record.snapshot.log[0].time, 1700000000000)
  assert.equal(record.info.title, 'Grok title')
  assert.equal(calls[1][1].limit, 3)
  rows.push(envelope('tail', 35))
  await history.read(record)
  await history.read(record)
  assert.equal(record.snapshot.log.length, 36)
  rows.splice(2, 34, envelope('replacement', 2))
  await history.read(record)
  assert.deepEqual(record.snapshot.log.map(row => row.update.content.text), ['0', '1', 'replacement'])
})

test('Grok 未读核对只取已发现会话的输入索引，不打开会话或读取正文', async () => {
  let promptStarts = []
  const f = fixture({ grok: true }, (method, params) => {
    assert.equal(method, '_x.ai/session/updates')
    assert.deepEqual(params, { sessionId, cwd, offset: 0, limit: 0 })
    return { result: { updates: [], totalCount: 1, promptStarts } }
  })
  f.records.clear()
  const check = () => f.act('hasPrompts', { cwd: '/ignored' })
  assert.deepEqual(await check(), { hasPrompts: false })
  promptStarts = [0]
  assert.deepEqual(await check(), { hasPrompts: true })
  promptStarts = undefined
  assert.deepEqual(await check(), {})
  await assert.rejects(f.act('hasPrompts', { sessionId: 'missing' }), { status: 404 })
  assert.equal(f.calls.length, 3)
  assert.equal(f.records.size, 0)
})

test('AIR 目录分页、订阅与批量正文按原生工作目录解析，删除只在确认后移除', async () => {
  const row = { ...info, title: 'original', _meta: { jetbrains: { air: { archived: true, agentWorktree: true } } } }
  const f = fixture(claude, (method, params) => {
    switch (method) {
      case 'session/list':
        assert.equal(params._meta.jetbrains.air.list.archived, 'all')
        return params.cursor ? { sessions: [row] } : { sessions: [], nextCursor: 'next' }
      case '_session/list/subscribe': return { subscriptionId: 'sub' }
      case '_session/list/unsubscribe': return {}
      case '_session/read': return {}
      case '_session/batch_get':
        assert.equal(params._meta.jetbrains.air.cwd, cwd)
        return { sessions: [{ ...info, _meta: { jetbrains: { air: {
          transcriptTextSnapshot: { messages: [{ text: 'needle' }] },
        } } } }] }
      case '_session/unarchive': return {}
      case 'session/set_title': return { title: params.title }
      case 'session/delete': return {}
      default: throw new Error(method)
    }
  })
  const watch = new AbortController()
  const [entry] = await f.history.list(f.transport, undefined, watch.signal)
  assert.equal(entry.archived, true)
  assert.equal(entry.worktree, true)
  await f.history.watch(f.record, watch.signal)
  f.history.notify(f.transport, '_session/list/changes', { subscriptionId: 'sub', sessions: [{ ...row, title: 'external' }] })
  assert.equal(f.record.info.title, 'external')
  const found = await f.act('search', { query: 'needle', filter: 'only' })
  assert.equal(found.items[0].snippet, 'needle')
  assert.deepEqual((await f.act('search', { query: 'needle', filter: 'only', seen: [sessionId] })).items, [])
  assert.equal((await f.act('unarchive')).session.archived, false)
  assert.equal((await f.act('rename', { title: 'changed' })).session.title, 'changed')
  watch.abort()
  await f.act('delete')
  assert.equal(f.records.size, 0)
  assert.equal(f.discovered.size, 0)
  assert.ok(f.calls.some(([method]) => method === '_session/list/unsubscribe'))
})

test('Claude 正文检索优先本地命中，有限并发隔离单项失败并只重读变化的会话', async () => {
  let live = 0, peak = 0
  const f = fixture(claude, async (method, { sessionIds: [id] }) => {
    assert.equal(method, '_session/batch_get')
    peak = Math.max(peak, ++live)
    await new Promise(resolve => setImmediate(resolve))
    live--
    if (id === 'bad') throw new Error('unavailable')
    return { sessions: [{ sessionId: id, _meta: { jetbrains: { air: {
      transcriptTextSnapshot: { messages: [{ text: 'body ' + id }] },
    } } } }] }
  })
  f.discovered.clear()
  const row = id => ({ sessionId: id, cwd, updatedAt: '2026-01-01T00:00:00Z' })
  for (const id of ['bad', ...Array.from({ length: 12 }, (_, i) => 's' + i)]) f.discovered.set(id, row(id))
  f.discovered.set('title', { ...row('title'), title: 'body title' })
  const first = await f.act('search', { query: 'body' })
  assert.deepEqual(first.items.map(row => row.sessionId), ['title', ...Array.from({ length: 12 }, (_, i) => 's' + i)])
  assert.ok(peak > 1 && peak < 12)
  f.calls.length = 0
  f.discovered.set('s1', { ...row('s1'), updatedAt: '2026-01-02T00:00:00Z' })
  assert.equal((await f.act('search', { query: 'body s1' })).items.length, 3)
  assert.deepEqual(f.calls.map(([, params]) => params.sessionIds[0]), ['bad', 's1', 'title'])
})

test('Grok Agent Host 搜索复用已读正文，目录时间和本地修订变化只重读对应会话', async () => {
  const f = fixture({ agentHost: true }, assert.fail)
  const reads = []
  f.transport.read = async row => {
    reads.push(row.sessionId)
    return [{ kind: 'prompt', content: [{ type: 'text', text: 'saved ' + row.sessionId }] }]
  }
  const updatedAt = '2026-01-01T00:00:00Z'
  f.record.updateInfo({ updatedAt })
  for (let i = 1; i < 60; i++) f.discovered.set('s' + i, { sessionId: 's' + i, cwd, updatedAt })
  const search = query => f.act('search', { query })
  assert.equal((await search('unmatched')).items.length, 0)
  assert.equal(reads.length, 60)
  reads.length = 0
  assert.deepEqual((await search('saved s15')).items.map(item => item.sessionId), ['s15'])
  assert.deepEqual(reads, [])
  f.discovered.get('s15').updatedAt = '2026-01-01T00:00:01Z'
  f.record.update(chunk('agent', 'new message'))
  await search('unmatched')
  assert.deepEqual(reads, [sessionId, 's15'])
})

test('空闲只读历史按近期访问回收，保留在线观察和提交回执，重新进入从头重放', async t => {
  const f = fixture({ sessionRead: true }, (method, params, emit) => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    assert.equal(method, '_session/read')
    emit(chunk('user', params.sessionId))
    return { cursorId: 'saved' }
  })
  const hold = new AbortController()
  await f.history.watch(f.record, hold.signal)
  const visited = []
  for (let i = 0; i < 48; i++) {
    const id = 'r' + i
    const row = { sessionId: id, cwd }
    const record = new AcpSession(row, () => {})
    if (i === 0) {
      record.useNewSession(f.transport, {}, await f.transport.ready)
      await record.prompt('accepted', prompt)
      await new Promise(resolve => setImmediate(resolve))
      record.detach(f.transport)
    }
    f.records.set(id, record)
    f.discovered.set(id, row)
    const view = new AbortController()
    await f.history.watch(record, view.signal)
    view.abort()
    visited.push(record)
  }
  assert.deepEqual(f.record.snapshot.log.map(item => item.update.content.text), [sessionId])
  assert.equal(visited.at(-1).snapshot.log.length, 1)
  assert.ok([...f.records.values()].filter(record => record.snapshot.log.length).length < visited.length)
  assert.ok(f.discovered.has('r0'))
  const old = f.records.get('r0')
  assert.equal(old.receipt('accepted', prompt), true)
  assert.equal(old.snapshot.log.length, 0)
  await f.history.watch(old, t.signal)
  assert.deepEqual(f.calls.at(-1)[1].replayFrom, { type: 'start' })
  assert.equal(old.snapshot.log[0].update.content.text, 'r0')
  hold.abort()
})

for (const [reason, grok] of [['复访立即取消', false], ['Grok 引用读取失败', true]]) {
  test(reason + '后旧正文仍受近期缓存限制', async t => {
    const f = fixture(grok ? { agentHost: true, loadSession: true } : { sessionRead: true }, (method, params, emit) => {
      emit(chunk('user', params.sessionId))
      return { cursorId: 'saved' }
    })
    f.transport.read = async ({ sessionId }) => [{ kind: 'prompt', content: [{ type: 'text', text: sessionId }] }]
    await f.history.read(f.record, t.signal, true)
    if (grok) {
      t.mock.method(f.transport, 'read', async () => { throw new Error('offline') }, { times: 1 })
      await assert.rejects(f.history.read(f.record, t.signal, true), /offline/)
    } else {
      const view = new AbortController()
      const opening = f.history.watch(f.record, view.signal)
      view.abort()
      await assert.rejects(opening, { name: 'AbortError' })
    }
    assert.equal(f.record.snapshot.log.length, 1)
    for (let i = 0; i < 16; i++) {
      const row = { sessionId: 'next-' + i, cwd }
      const record = new AcpSession(row, () => {})
      f.records.set(row.sessionId, record)
      f.discovered.set(row.sessionId, row)
      await f.history.read(record, t.signal, true)
    }
    assert.equal(f.record.snapshot.log.length, 0)
    assert.equal(f.records.has(sessionId), false)
  })
}

test('Grok 对话回退核对原生索引，拒绝过期锚点，编辑重发只复用历史中的附件', async () => {
  const f = fixture({ grok: true }, (method, params) => {
    if (method === '_x.ai/rewind/points') return { rewind_points: [{ prompt_index: 4 }] }
    if (method === '_x.ai/rewind/execute') {
      assert.deepEqual(params, { sessionId, targetPromptIndex: 4, mode: 'conversation_only', force: false })
      return { success: true }
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    throw new Error(method)
  })
  const file = { type: 'resource_link', uri: 'file:///workspace/keep', name: 'keep' }
  f.record.useNewSession(f.transport, {}, await f.transport.ready)
  f.record.update(chunk('user', 'old', 'u', { promptIndex: 4 }))
  f.record.update({ sessionUpdate: 'user_message_chunk', messageId: 'u', content: file })
  f.record.update(chunk('agent', 'reply', 'a'))
  const target = { turn: 0, turnCount: 1, anchor: { targetPromptIndex: 4 } }
  await assert.rejects(f.act('rewind', { ...target, anchor: { targetPromptIndex: 5 } }), { status: 409 })
  assert.equal(f.calls.length, 0)
  await f.act('rewind', { ...target, text: 'edited', requestId: 'edit-1' })
  assert.deepEqual(f.calls.at(-1)[1].prompt, [{ type: 'text', text: 'edited' }, file])
  assert.equal(f.record.snapshot.log[0].kind, 'prompt')
})

test('Claude 精确分支和回退跟随消息锚点，v2 和无锚点首轮不开放回退', async () => {
  const updates = [chunk('user', 'first', 'u1'), chunk('agent', 'one', 'a1'),
    { sessionUpdate: 'cursor_update', cursorId: 'second', anchor: { type: 'user_message', position: 'before', messageId: 'u2' },
      capabilities: { fork: {}, rewind: {} } },
    chunk('user', 'second', 'u2'), chunk('agent', 'two', 'a2')]
  const f = fixture(claude, (method, params) => {
    if (method === 'session/fork') return { sessionId: 'branch' }
    if (method === '_session/rewind') return { rewound: true }
    throw new Error(method)
  })
  f.record.useNewSession(f.transport, {}, claude)
  for (const update of updates) f.record.update(update)
  const log = f.record.snapshot.log
  const entries = projectAcpEvents(log, 'idle', 'fixture')
  const binding = { eventSource: { getSnapshot: () => ({ entries }) }, session: {} }
  let caps = claude
  const updateHistory = attachAcpHistory(binding, { getSnapshot: () => caps }, f.act)
  updateHistory(log)
  const end = entries.find(row => row.event.type === 'turn/end').event.seq
  const anchor = binding.session.turnAtEnd(end)
  assert.deepEqual(anchor.anchor, { cursorId: 'second' })
  assert.equal((await f.act('fork', anchor)).session.sessionId, 'branch')
  assert.equal(f.calls[0][1].cursorId, 'second')
  const [first, second] = entries.filter(row => row.event.type === 'user/message').map(row => row.event.seq)
  assert.equal(binding.session.editableInput(1, first), undefined)
  const input = binding.session.editableInput(2, second)
  assert.equal(input.text, 'second')
  caps = { ...claude, v2: true }
  assert.equal(binding.session.editableInput(2, second), undefined)
  await f.act('rewind', input.beforeTurnId)
  assert.equal(acpHistoryTurns(f.record.snapshot.log, claude).length, 1)
})

test('连续输入按原生身份分轮，回复、分支、编辑和回退都指向实际输入', async () => {
  const caps = { grok: true }
  const log = [chunk('user', 'first', undefined, { promptIndex: 0 }),
    chunk('user', 'sec', undefined, { promptIndex: 1 }), chunk('user', 'ond', undefined, { promptIndex: 1 }),
    chunk('agent', 'reply')].map((update, time) => ({ kind: 'update', update, replay: true, time }))
  const entries = projectAcpEvents(log, 'idle', 'fixture')
  const binding = { eventSource: { getSnapshot: () => ({ entries }) }, session: {} }
  const calls = []
  attachAcpHistory(binding, { getSnapshot: () => caps }, (...args) => calls.push(args))(log)
  const users = entries.filter(row => row.event.type === 'user/message')
  assert.deepEqual(users.map(row => row.event.data.content[0].text), ['first', 'second'])
  const { session } = binding
  const target = { turn: 1, turnCount: 2, anchor: { targetPromptIndex: 1 } }
  assert.deepEqual(session.editableInput(2, users[1].event.seq).beforeTurnId, target)
  assert.deepEqual(session.turnAtEnd(entries.at(-1).event.seq), target)
  const reply = entries.find(row => row.event.type === 'assistant/message')
  await session.rewindHistory(session.finishedTurnOfReply(reply.event.data.message.id))
  assert.deepEqual(calls, [['rewind', target]])
})

test('消息分页按正文命中并保留 DSH 用户与助手定位身份', () => {
  const log = [chunk('user', 'x?'.repeat(20)), chunk('agent', 'x?')].map(update => ({ kind: 'update', replay: true, update }))
  const entries = projectAcpEvents(log, 'idle', 'fixture')
  const first = searchAcpMessages(entries, 'x?')
  assert.equal(first.data.length, 20)
  assert.equal(first.data[0].target.kind, 'input-message')
  const next = searchAcpMessages(entries, 'x?', first.nextCursor)
  assert.equal(next.data.length, 1)
  assert.equal(next.data[0].target.kind, 'assistant-step')
})

test('多个只读观察者共用订阅，释放一个不会取消另一端，也不重复启动选项查询', async () => {
  const gate = Promise.withResolvers()
  const caps = { ...claude, sessionCapabilities: { ...claude.sessionCapabilities, options: {} } }
  const f = fixture(caps, async (method, params, emit) => {
    if (method === '_session/list/subscribe') return { subscriptionId: 's1' }
    if (method === '_session/list/unsubscribe') return {}
    if (method === '_session/read') {
      await gate.promise
      emit(chunk('agent', 'shared'))
      return { cursorId: '1' }
    }
    if (method === 'session/options') {
      assert.deepEqual(params, info)
      return { configOptions: [{ id: 'access', type: 'boolean', currentValue: true }] }
    }
    throw new Error(method)
  })
  const left = new AbortController()
  const right = new AbortController()
  const first = f.history.watch(f.record, left.signal)
  const second = f.history.watch(f.record, right.signal)
  await Promise.resolve()
  left.abort()
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(f.record.snapshot.log[0].update.content.text, 'shared')
  assert.equal(f.record.snapshot.configOptions[0].id, 'access')
  assert.deepEqual(f.calls.map(([method]) => method), ['_session/list/subscribe', '_session/read', 'session/options'])
  right.abort()
  await Promise.resolve()
  assert.equal(f.calls.at(-1)[0], '_session/list/unsubscribe')
})

test('Grok ACP 按原生索引读取首次输出，复用的索引、子会话和多次生成不影响整轮统计', async t => {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  const folder = join(home, 'sessions', encodeURIComponent(cwd), sessionId)
  await mkdir(folder, { recursive: true })
  const events = [0, 1, 1, 2].flatMap(index => ['turn_started', 'first_token', 'first_token', 'turn_ended']
    .map((type, n) => JSON.stringify({ type, turn_number: index, session_id: index === 2 ? 'child' : sessionId,
      session_relationship: 'primary', ts: new Date(n * 250).toISOString(), model_id: 'grok-4.5', text: 'private' })))
  await writeFile(join(folder, 'events.jsonl'), events.join('\n') + '\n')
  const grokMetrics = await grokAcpTimings({ command: 'grok', env: { GROK_HOME: home } }, info, t.signal)
  assert.deepEqual(grokMetrics, { 0: { ttftMs: 250, model: 'grok-4.5' } })
  const log = [0, 1].flatMap(promptIndex => [
    chunk('user', 'input', undefined, { promptIndex, modelId: 'grok-4.7' }),
    { sessionUpdate: 'turn_completed', elapsed_ms: 1500, usage: { modelCalls: 3, inputTokens: 100, outputTokens: 15 } },
  ]).map(update => ({ kind: 'update', replay: true, update, time: 99 }))
  const project = createAcpProjections()
  const snapshot = { log, capabilities: { grok: true }, info, status: 'idle' }
  const initial = project(snapshot, undefined, 0)
  assert.equal(initial.codexStats.ttftTurns, 0)
  const { codexStats, codexTurnEnvironments } = project({ ...snapshot, grokMetrics }, undefined, log.length)
  assert.equal(codexStats.ttftTurns, 1)
  assert.equal(codexStats.ttftMs, 250)
  assert.equal(codexStats.calls, 6)
  assert.equal(codexStats.timedMs, 3000)
  assert.equal(codexStats.timedTokens, 30)
  assert.deepEqual([...codexTurnEnvironments.values()], [{ cwd, model: 'grok-4.5' }, { cwd, model: 'grok-4.7' }])
})

test('Grok 计时只解析新增行，跨批次保留未完成轮次，重写和截断后不沿用旧计时', async t => {
  const f = await terminal(t)
  const config = { command: 'grok', env: { GROK_HOME: f.transport.antigravityHome } }
  const folder = join(config.env.GROK_HOME, 'sessions', encodeURIComponent(cwd), sessionId)
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'events.jsonl')
  const event = (type, ms, turn_number) => JSON.stringify({ type, session_id: sessionId, turn_number,
    session_relationship: 'primary', model_id: 'model', ts: new Date(ms).toISOString() }) + '\n'
  const start = index => event('turn_started', 0, index)
  const finish = ms => event('first_token', ms) + event('turn_ended', 1000)
  const read = previous => grokAcpTimings(config, info, t.signal, previous)
  const prefix = start(0) + finish(10) + start(1)
  await writeFile(file, prefix)
  const first = await read()
  assert.deepEqual(first, { 0: { ttftMs: 10, model: 'model' } })
  const parse = t.mock.method(JSON, 'parse')
  assert.equal(await read(first), first)
  assert.equal(parse.mock.callCount(), 0)
  await appendFile(file, finish(25))
  const second = await read(first)
  assert.equal(parse.mock.callCount(), 2)
  parse.mock.restore()
  assert.equal(first[1], undefined)
  assert.equal(second[1].ttftMs, 25)
  await appendFile(file, start(0))
  const reused = await read(second)
  assert.deepEqual(reused, { 1: second[1] })
  assert.equal(second[0].ttftMs, 10)
  // 即使同一个 inode 变长，替换过的前缀仍要重新关联。
  await writeFile(file, start(3) + finish(30) + prefix + finish(35))
  const replaced = await read(reused)
  assert.deepEqual(Object.keys(replaced), ['0', '1', '3'])
  assert.equal(replaced[1].ttftMs, 35)
  await writeFile(file, start(4) + finish(40).slice(0, -7))
  const partial = await read(replaced)
  assert.deepEqual(partial, {})
  await appendFile(file, finish(40).slice(-7))
  assert.deepEqual(await read(partial), { 4: { ttftMs: 40, model: 'model' } })
  await assert.rejects(grokAcpTimings(config, info, AbortSignal.abort(), replaced), { name: 'AbortError' })
  const stop = new AbortController()
  await appendFile(file, event('other', 42).repeat(3000))
  const original = JSON.parse
  t.mock.method(JSON, 'parse', line => {
    stop.abort()
    return original(line)
  }, { times: 1 })
  await assert.rejects(grokAcpTimings(config, info, stop.signal), { name: 'AbortError' })
})

test('Grok 搜索越过被筛掉的分页，按原生提示位置分支且保留来源目录', async () => {
  const f = fixture({ grok: true }, (method, params) => {
    if (method === '_x.ai/session/search') return params.offset
      ? { results: [{ ...info, summary: 'found', snippet: 'text' }] }
      : { results: [{ sessionId: 'archived', cwd }], nextOffset: 1 }
    if (method === '_x.ai/session/fork') return { newSessionId: 'forked', newCwd: cwd }
    throw new Error(method)
  })
  const search = await f.act('search', { query: 'text', archived: ['archived'] })
  assert.equal(search.items.length, 1)
  assert.equal(search.items[0].snippet, 'text')
  f.record.useNewSession(f.transport, {}, { grok: true })
  f.record.update(chunk('user', 'prompt', 'u', { promptIndex: 0 }))
  f.record.update(chunk('agent', 'reply', 'a'))
  const result = await f.act('fork', { turnCount: 1, turn: 0, anchor: { targetPromptIndex: 0 } })
  assert.equal(result.session.sessionId, 'forked')
  assert.deepEqual(f.calls.at(-1)[1], { sourceSessionId: sessionId, sourceCwd: cwd, newCwd: cwd, targetPromptIndex: 0 })
})

test('ACP 全局搜索与会话正文共用消息边界，完整消息替换分片，工具和子会话不串入', async () => {
  const f = fixture({ v2: true }, assert.fail)
  const log = [
    chunk('user', '草稿', 'u'),
    { sessionUpdate: 'user_message', messageId: 'u', content: [{ type: 'text', text: '已确认' }] },
    chunk('agent', '第一段', 'a'), chunk('agent', '旧正文', 'b'), chunk('agent', '续写', 'a'),
    { sessionUpdate: 'agent_message', messageId: 'b', content: [{ type: 'content', content: { type: 'text', text: '修订正文' } }] },
    { ...chunk('agent', '子会话正文'), childSessionId: 'child' },
    { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'test', status: 'completed' },
    chunk('agent', '工具之后'),
    chunk('user', '第二轮', 'u'), chunk('agent', '另一轮答复', 'a'),
  ].map((update, time) => ({ kind: 'update', replay: true, time, update }))
  f.record.applyHistory(f.transport, log)
  const entries = projectAcpEvents(log, 'idle', 'test')
  for (const query of ['已确认', '第一段续写', '修订正文', '工具之后', '另一轮答复']) {
    assert.equal(searchAcpMessages(entries, query).data.length, 1, query)
    assert.deepEqual((await f.act('search', { query })).items.map(item => item.snippet), [query])
  }
  for (const query of ['草稿', '旧正文', '第一段旧正文', '子会话正文', '修订正文工具之后']) {
    assert.deepEqual((await f.act('search', { query })).items, [], query)
  }
})

test('Grok 历史只有完成回执时仍分隔正文，已显示工具的后续更新不切断分片', async () => {
  const caps = { agentHost: true }
  const f = fixture(caps, assert.fail)
  const tool = { callId: 'shell', toolCall: { shellToolCall: { args: { command: 'pwd' }, result: { success: { stdout: cwd } } } } }
  const log = [
    userEntry({ text: '开始', messageId: 'request' }, 1),
    stepEntry({ textDelta: { text: '调用前' } }, 2),
    stepEntry({ toolCallCompleted: tool }, 3),
    stepEntry({ textDelta: { text: '调用后' } }, 4),
    stepEntry({ toolCallCompleted: tool }, 5),
    stepEntry({ textDelta: { text: '续写' } }, 6),
  ].map(entry => ({ ...entry, replay: true }))
  f.record.applyHistory(f.transport, log)
  const events = projectAcpEvents(log, 'idle', 'grok', new Map(), cwd, caps)
  assert.equal(events.filter(row => row.event.type === 'tool/call').length, 1)
  for (const [query, expected] of [['调用前调用后', []], ['调用前', ['调用前']], ['调用后续写', ['调用后续写']]]) {
    const snippets = (await f.act('search', { query })).items.map(row => row.snippet)
    assert.deepEqual(snippets, expected)
    assert.deepEqual(searchAcpMessages(events, query).data.map(row => row.snippet), expected)
  }
})

test('ACP 检索不会跨计划、压缩或独立推理消息拼接无 ID 正文', async () => {
  const f = fixture({ v2: true }, assert.fail)
  for (const middle of [
    { sessionUpdate: 'plan_update', plan: { type: 'markdown', content: '计划' } },
    { sessionUpdate: 'compaction_update', status: 'completed' },
    { sessionUpdate: 'agent_thought_chunk', messageId: 'thinking', content: { type: 'text', text: '推理' } },
  ]) {
    const log = [chunk('user', '问题'), chunk('agent', '左'), middle, chunk('agent', '右')]
      .map((update, time) => ({ kind: 'update', update, replay: true, time }))
    f.record.applyHistory(f.transport, log)
    const events = projectAcpEvents(log, 'idle', 'test')
    assert.equal(searchAcpMessages(events, '左右').data.length, 0)
    assert.deepEqual((await f.act('search', { query: '左右' })).items, [])
    assert.deepEqual((await f.act('search', { query: '推理' })).items, [])
  }
})

test('跨轮结束的后台调用只更新原位置，不切断当前轮次的检索正文', async () => {
  const f = fixture({ v2: true }, assert.fail)
  const log = [
    chunk('user', '开始'),
    { sessionUpdate: 'tool_call', toolCallId: 'job', title: 'job', status: 'in_progress',
      rawInput: { run_in_background: true }, rawOutput: '已启动' },
    chunk('user', '继续'),
    chunk('agent', '下一'),
    { sessionUpdate: 'tool_call_update', toolCallId: 'job', status: 'completed', rawOutput: '已退出' },
    chunk('agent', '步'),
  ].map((update, time) => ({ kind: 'update', update, replay: true, time }))
  f.record.applyHistory(f.transport, log)
  const events = projectAcpEvents(log, 'idle', 'test')
  assert.equal(events.filter(row => row.event.type === 'tool/call').length, 1)
  assert.equal(searchAcpMessages(events, '下一步').data.length, 1)
  assert.deepEqual((await f.act('search', { query: '下一步' })).items.map(row => row.snippet), ['下一步'])
  assert.equal(log[1].update.status, 'in_progress')
})

test('ACP 检索按原生 ID 排除插话回显，只在子智能体首次出现时分隔正文', async () => {
  const f = fixture({ v2: true }, assert.fail)
  const echo = { kind: 'update', update: { sessionUpdate: 'interjection', interjectionId: 's', text: '插话回显' } }
  const steer = { kind: 'steer', requestId: 's', content: [{ type: 'text', text: '插话原稿' }] }
  const answer = text => ({ kind: 'update', update: chunk('agent', text) })
  const log = [
    { kind: 'prompt', requestId: 'a', content: [{ type: 'text', text: '开始' }] },
    answer('工具前'), { kind: 'update', update: { sessionUpdate: 'subagent_spawned', subagentSessionId: 'kid' } },
    answer('工具后'), echo, answer('续写'), steer,
    { kind: 'prompt', requestId: 'b', content: [{ type: 'text', text: '继续' }] },
    answer('下一'), { kind: 'update', update: { sessionUpdate: 'subagent_finished', subagent_id: 'kid', result: '内部结果' } },
    answer('步'), { kind: 'update', update: { sessionUpdate: 'interjection', interjectionId: 'other', text: '外部插话' } },
  ]
  f.record.applyHistory(f.transport, log)
  const entries = projectAcpEvents(log, 'idle', 'test')
  for (const [query, count] of [['工具前工具后', 0], ['工具后续写', 1], ['插话回显', 0], ['插话原稿', 1],
    ['下一步', 1], ['内部结果', 0], ['外部插话', 1]]) {
    assert.equal(searchAcpMessages(entries, query).data.length, count, query)
    assert.equal((await f.act('search', { query })).items.length, count, query)
  }
})

test('没有消息 ID 的推理和正文共享助手节点，完整消息只替换同类预览', async () => {
  const f = fixture({ v2: true }, assert.fail)
  const full = (sessionUpdate, text) => ({ sessionUpdate, content: [{ type: 'text', text }] })
  const log = [chunk('user', '问题'),
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '推理预览' } },
    chunk('agent', '回答预览'), full('agent_message', '回答正文'), full('agent_thought', '完整推理'),
  ].map((update, time) => ({ kind: 'update', time, update, replay: true }))
  f.record.applyHistory(f.transport, log)
  const expected = [{ type: 'reasoning', text: '完整推理' }, { type: 'text', text: '回答正文' }]
  const entries = projectAcpEvents(log, 'idle', 'test')
  assert.deepEqual(entries.filter(row => row.event.type === 'assistant/message').map(row => row.event.data.message.content), [expected])
  const project = createAcpEventProjector('test')
  const turns = acpHistoryTurns(log)
  const preview = project(log.slice(0, 3), 0, 'running', new Map(), turns)
  assert.deepEqual(project(log, 3, 'idle', new Map(), turns), entries)
  assert.deepEqual(preview.find(row => row.event.type === 'assistant/message').event.data.message.content.map(item => item.text),
    ['推理预览', '回答预览'])
  assert.deepEqual((await f.act('search', { query: '回答正文' })).items.map(item => item.snippet), ['回答正文'])
  for (const query of ['完整推理', '预览']) assert.deepEqual((await f.act('search', { query })).items, [])
})

test('v2 完整消息覆盖增量内容，保留用户附件和精确的助手消息锚点', () => {
  const file = { type: 'resource_link', uri: 'file:///workspace/ref', name: 'ref' }
  const log = [chunk('user', 'partial', 'u'), {
    sessionUpdate: 'user_message', messageId: 'u', content: [{ type: 'content', content: { type: 'text', text: 'full' } }, file],
  }, { sessionUpdate: 'agent_message', messageId: 'a', content: [{ type: 'text', text: 'answer' }] }]
    .map(update => ({ kind: 'update', update, replay: true }))
  const [turn] = acpHistoryTurns(log, { ...claude, v2: true })
  assert.deepEqual(turn.content, [{ type: 'text', text: 'full' }, file])
  assert.deepEqual(turn.fork, { messageId: 'a' })
  assert.equal(turn.rewind, undefined)
})

test('并发目录刷新不能复活已删除的会话，未协商的写操作不投递', async () => {
  const page = Promise.withResolvers()
  const f = fixture({ sessionCapabilities: { list: {}, delete: {} } }, method => {
    if (method === 'session/list') return page.promise
    if (method === 'session/delete') return {}
    throw new Error(method)
  })
  await assert.rejects(f.act('rename', { title: 'not supported' }), { status: 409 })
  const refresh = f.history.list(f.transport, undefined, f.controller.signal)
  await f.act('delete')
  page.resolve({ sessions: [info] })
  assert.deepEqual(await refresh, [])
  assert.deepEqual(f.calls.map(([method]) => method), ['session/list', 'session/delete'])
  assert.equal(f.discovered.size, 0)
})

const readable = { sessionRead: true, loadSession: true, air: ['sessionBatchGet', 'asyncTasks'],
  sessionCapabilities: { close: {}, list: {} } }
const prompt = [{ type: 'text', text: 'question' }]

function idleClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  return async (ms = 5000) => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('最后一个观察者离开后发生异常断流，历史仍受近期缓存上限约束', async t => {
  const advance = idleClock(t)
  const f = fixture(readable, assert.fail)
  const visited = []
  for (let i = 0; i < 24; i++) {
    const row = { sessionId: 'disconnect-' + i, cwd }
    const record = new AcpSession(row, () => {})
    f.records.set(row.sessionId, record)
    record.useNewSession(f.transport, {}, readable)
    const view = new AbortController()
    await f.history.watch(record, view.signal)
    record.update(chunk('agent', 'response'))
    view.abort()
    record.disconnect(new Error('stream closed'))
    visited.push(record)
  }
  await advance()
  assert.equal(visited.filter(record => record.snapshot.log.length).length, 16)
  assert.equal(visited[0].snapshot.log.length, 0)
  assert.equal(visited.at(-1).snapshot.log.length, 1)
  assert.deepEqual(f.calls, [])
})

test('最后一个观察者离开才关闭，短暂重连撤销关闭，再次查看从头读取并保留提交回执', async t => {
  const advance = idleClock(t)
  const f = fixture(readable, (method, params, emit) => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === '_session/batch_get') return { sessions: [info] }
    if (method === 'session/close') return {}
    if (method === '_session/read') {
      assert.deepEqual(params.replayFrom, { type: 'start' })
      emit(chunk('user', 'external'))
      return { cursorId: 'fresh' }
    }
    throw new Error(method)
  })
  f.record.useNewSession(f.transport, {}, readable)
  const left = new AbortController()
  const right = new AbortController()
  await f.history.watch(f.record, left.signal)
  await f.history.watch(f.record, right.signal)
  await f.history.use(f.record, t.signal, () => f.record.prompt('request', prompt))
  left.abort()
  await advance()
  right.abort()
  await advance(4900)
  const reconnect = new AbortController()
  await f.history.watch(f.record, reconnect.signal)
  await advance()
  assert.deepEqual(f.calls.map(([method]) => method), ['session/prompt'])
  reconnect.abort()
  await advance()
  assert.equal(f.record.transport, undefined)
  assert.equal(f.record.receipt('request', prompt), true)
  await f.history.watch(f.record, t.signal)
  assert.equal(f.record.snapshot.log[0].update.content.text, 'external')
  assert.deepEqual(f.calls.map(([method]) => method), ['session/prompt', '_session/batch_get', 'session/close', '_session/read'])
})

test('空闲核对短暂失败或延迟落盘、关闭短暂失败时退避重试，每次复查落盘状态', async t => {
  const advance = idleClock(t)
  let checks = 0, closes = 0
  const f = fixture(readable, method => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === '_session/batch_get') {
      if (++checks === 1) throw new Error('offline')
      return { sessions: checks === 2 ? [] : [info] }
    }
    if (method === 'session/close' && ++closes === 1) throw new Error('busy')
    return {}
  })
  f.record.useNewSession(f.transport, {}, readable)
  await f.history.use(f.record, t.signal, () => f.record.prompt('first', prompt))
  for (const [index, delay] of [5000, 10000, 20000, 40000].entries()) {
    await advance(delay - 1)
    assert.equal(checks, index)
    await advance(1)
    assert.equal(checks, index + 1)
    assert.equal(closes, Math.max(0, index - 1))
  }
  assert.equal(f.record.transport, undefined)
  assert.equal(f.record.receipt('first', prompt), true)
})

test('重复关闭失败不会无限轮询，复访取消重试，后续写入不受失败影响', async t => {
  const advance = idleClock(t)
  let closes = 0
  const f = fixture(readable, method => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === '_session/batch_get') return { sessions: [info] }
    if (method === 'session/close' && ++closes < 6) throw new Error('busy')
    return {}
  })
  f.record.useNewSession(f.transport, {}, readable)
  const send = id => f.history.use(f.record, t.signal, () => f.record.prompt(id, prompt))
  await send('a')
  await advance()
  const view = new AbortController()
  await f.history.watch(f.record, view.signal)
  await advance(60000)
  assert.equal(closes, 1)
  view.abort()
  for (let i = 0; i < 8; i++) await advance(120000)
  assert.equal(closes, 5)
  assert.equal(f.record.transport, f.transport)
  await send('b')
  await advance()
  assert.equal(f.record.transport, undefined)
})

test('关闭期间复访又取消，迟到的失败仍允许无人查看的会话继续释放', async t => {
  const advance = idleClock(t)
  const closing = Promise.withResolvers()
  let attempts = 0
  const f = fixture(readable, method => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === '_session/batch_get') return { sessions: [info] }
    if (method === 'session/close' && ++attempts === 1) return closing.promise
    return {}
  })
  f.record.useNewSession(f.transport, {}, readable)
  await f.history.use(f.record, t.signal, () => f.record.prompt('first', prompt))
  await advance()
  const view = new AbortController()
  const opening = f.history.watch(f.record, view.signal)
  await advance(0)
  view.abort()
  await assert.rejects(opening, { name: 'AbortError' })
  closing.reject(new Error('offline'))
  await advance(0)
  await advance()
  assert.equal(attempts, 2)
  assert.equal(f.record.transport, undefined)
})

test('暂停队列、审批及已公布的后台任务都阻止释放，未落盘前不关闭', async t => {
  const advance = idleClock(t)
  const done = Promise.withResolvers()
  let persisted = false
  const f = fixture(readable, method => {
    if (method === 'session/prompt') return done.promise
    if (method === '_session/batch_get') return { sessions: persisted ? [info] : [] }
    if (method === 'session/close') return {}
    throw new Error(method)
  })
  f.record.useNewSession(f.transport, {}, readable)
  const view = new AbortController()
  await f.history.watch(f.record, view.signal)
  await f.record.prompt('first', prompt)
  await f.record.prompt('pending', prompt)
  view.abort()
  await advance()
  done.resolve({ stopReason: 'cancelled' })
  await advance(0)
  await advance()
  assert.equal(f.record.snapshot.queue.length, 1)
  await f.record.changeQueue('pending', { kind: 'remove' })
  const reply = f.record.requestPermission('session/request_permission', { options: [], toolCall: {} }, t.signal)
  await advance()
  f.record.cancelPermissions()
  await reply
  f.record.update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'task' })
  await advance()
  assert.deepEqual(f.calls.map(([method]) => method), ['session/prompt'])
  f.record.update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'task', state: 'completed' })
  await advance()
  assert.equal(f.calls.at(-1)[0], '_session/batch_get')
  assert.equal(f.record.transport, f.transport)
  persisted = true
  f.record.updateInfo({ title: 'saved' })
  await advance()
  assert.equal(f.calls.at(-1)[0], 'session/close')
  assert.equal(f.record.transport, undefined)
})

test('写入取消尚未确认的释放，已经发出的关闭结束前不启动新的写会话', async t => {
  const advance = idleClock(t)
  const saving = Promise.withResolvers()
  const close = Promise.withResolvers()
  const write = Promise.withResolvers()
  const f = fixture(readable, method => {
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === '_session/batch_get') return saving.promise
    if (method === 'session/close') return close.promise
    if (method === 'session/load') return {}
    throw new Error(method)
  })
  f.record.useNewSession(f.transport, {}, readable)
  await f.history.use(f.record, t.signal, () => f.record.prompt('first', prompt))
  await advance()
  const operation = f.history.use(f.record, t.signal, () => write.promise)
  saving.resolve({ sessions: [info] })
  await advance(10000)
  assert.equal(f.calls.at(-1)[0], '_session/batch_get')
  write.resolve()
  await operation
  await advance()
  assert.equal(f.calls.at(-1)[0], 'session/close')
  const next = f.history.use(f.record, t.signal, () => f.record.prompt('second', prompt))
  await advance()
  assert.equal(f.calls.at(-1)[0], 'session/close')
  close.resolve({})
  await next
  assert.deepEqual(f.calls.slice(-2).map(([method]) => method), ['session/load', 'session/prompt'])
})

test('投递取消后立即释放等待，另一位观察者仍能完成同一次加载', async t => {
  const ready = Promise.withResolvers()
  const loading = Promise.withResolvers()
  const f = fixture({ loadSession: true }, () => { loading.resolve(); return ready.promise })
  const stop = new AbortController()
  let sent = false
  const use = f.history.use(f.record, stop.signal, () => { sent = true })
  await loading.promise
  const watching = f.history.watch(f.record, t.signal)
  stop.abort()
  const outcome = await Promise.race([use.catch(error => error.name), new Promise(resolve => setImmediate(resolve))])
  ready.resolve({})
  await watching
  await use.catch(() => {})
  assert.equal(outcome, 'AbortError')
  assert.equal(sent, false)
  assert.equal(f.record.snapshot.status, 'idle')
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load'])
})

test('只读引用不为普通来源启动写进程，也不把只读错误降级成 load', async t => {
  const ordinary = fixture({ loadSession: true }, () => assert.fail('不应加载'))
  await ordinary.history.read(ordinary.record, t.signal, true)
  assert.deepEqual(ordinary.calls, [])
  const f = fixture(readable, () => { throw Object.assign(new Error('in use'), { code: -32600, data: { reason: 'session_already_open' } }) })
  await assert.rejects(f.history.read(f.record, t.signal, true), { code: -32600 })
  assert.deepEqual(f.calls.map(([method]) => method), ['_session/read'])
})

test('旧只读游标在写入后失效，关闭过程中新进入的视图等待确认后重新读取', async t => {
  const advance = idleClock(t)
  const close = Promise.withResolvers()
  let stored = 'before'
  const f = fixture(readable, (method, params, emit) => {
    if (method === '_session/read') {
      assert.deepEqual(params.replayFrom, { type: 'start' })
      emit(chunk('user', stored))
      return { cursorId: stored }
    }
    if (method === 'session/load') {
      f.record.update(chunk('user', stored))
      return {}
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    if (method === 'session/close') return close.promise
    throw new Error(method)
  })
  const first = new AbortController()
  await f.history.watch(f.record, first.signal)
  await f.history.use(f.record, t.signal, () => f.record.prompt('new', prompt))
  first.abort()
  await advance()
  const reopening = f.history.watch(f.record, t.signal)
  await advance()
  assert.equal(f.calls.at(-1)[0], 'session/close')
  stored = 'after'
  close.resolve({})
  await reopening
  assert.deepEqual(f.record.snapshot.log.map(entry => entry.update.content.text), ['after'])
  assert.deepEqual(f.calls.map(([method]) => method), ['_session/read', 'session/load', 'session/prompt', 'session/close', '_session/read'])
})

test('Claude 原生归档会关闭已加载的会话，取消归档后首次写入重新加载', async () => {
  const caps = { ...claude, loadSession: true }
  const fixtureState = fixture(caps, () => ({}))
  const { record, transport, act, calls, history, controller } = fixtureState
  record.useNewSession(transport, {}, caps)
  await act('archive')
  assert.equal(record.transport, undefined)
  await act('unarchive')
  await history.use(record, controller.signal, async () => assert.equal(record.transport, transport))
  assert.deepEqual(calls.map(([method]) => method), ['_session/archive', '_session/unarchive', 'session/load'])
})
