import { serializeTaskResult } from '../src/host/codex-task-read.mjs'
import { delegatedPrompt } from '../src/shared/codex-delegation.js'
import { createTask } from '../src/host/codex-task-write.mjs'
import { createThreadSubmissionQueue } from '../src/host/thread-runtime.mjs'
import { createQueuedSteers } from '../src/host/queued-steers.mjs'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { taskMcp } from './support/task-mcp.mjs'

const callerId = 'a0b1c2d3-e4f5-4789-a012-345678901234'
const targetId = 'b0b1c2d3-e4f5-4789-a012-345678901234'
const caller = { threadId: callerId, turnId: 'caller-turn' }
const idle = { type: 'idle' }
const active = { type: 'active', activeFlags: [] }
const waiting = { type: 'active', activeFlags: ['waitingOnApproval'] }
const thread = (id, fields = {}) => ({
  id, cwd: '/project', modelProvider: 'openai', projectId: 'project', historyMode: 'paginated',
  name: 'Title', preview: 'Preview', status: idle, createdAt: 1, updatedAt: 2, ...fields,
})
const agentMessage = (id, text) => ({ type: 'agentMessage', id, phase: 'final_answer', text })
const completed = (id, items = []) => ({ id, status: 'completed', items })
const standalone = (t, handler, options) => taskMcp(t, handler, { caller, ...options })

function assertDelegationToolsApproved(config) {
  const server = config['mcp_servers.dsh_codex_tasks']
  for (const name of ['create_thread', 'fork_thread', 'send_message_to_thread']) {
    assert.equal(server.tools?.[name]?.approval_mode ?? server.default_tools_approval_mode, 'approve', name)
  }
}

test('同一线程的不同 UUID 写法共享提交顺序，独立线程不受阻，失败后仍能继续', async () => {
  const submit = createThreadSubmissionQueue()
  const gate = Promise.withResolvers()
  const order = []
  const first = submit(targetId, async () => {
    await gate.promise
    order.push('first')
    throw new Error('failed')
  })
  const next = submit(targetId.toUpperCase(), async () => order.push('second'))
  const last = submit(targetId.replaceAll('-', ''), async () => order.push('third'))
  await submit(callerId, async () => order.push('other'))
  gate.resolve()
  await Promise.all([assert.rejects(first, /failed/), next, last])
  assert.deepEqual(order, ['other', 'first', 'second', 'third'])
})

test('插话跟踪按同一 UUID 通知并跨页核对，确认后不再读更早的历史', async () => {
  const steers = createQueuedSteers()
  const item = { id: 'item', clientUserMessageId: 'msg' }
  const changes = []
  const release = steers.subscribe(targetId, change => changes.push(change))
  const record = steers.begin(targetId.toUpperCase(), item, 'original')
  steers.setStatus(record, 'unconfirmed')
  assert.equal(steers.find(targetId, item.id), record)
  assert.deepEqual(steers.list(callerId), [])
  const pages = []
  await steers.match(async (method, { cursor, threadId }) => {
    assert.equal(method, 'thread/turns/list')
    assert.equal(threadId, targetId)
    pages.push(cursor)
    return cursor ? { data: [completed('original', [{ type: 'userMessage', clientId: 'msg' }])], nextCursor: 'older' }
      : { data: [completed('newer', [])], nextCursor: 'original' }
  }, targetId, [])
  release()
  assert.deepEqual(pages, [undefined, 'original'])
  assert.deepEqual(steers.list(targetId.toUpperCase()), [])
  assert.equal(changes.at(-1).removedId, item.id)
})

test('标准输入输出注册九项原生任务工具，列表保留原生顺序和归档游标', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/list') return { result: { data: [thread(targetId), thread(callerId)], nextCursor: 'opaque' } }
  })
  const { result: { tools } } = await mcp.request('tools/list', {})
  assert.deepEqual(new Set(tools.map(tool => tool.name)), new Set([
    'list_threads', 'list_archived_threads', 'read_thread', 'wait_threads', 'send_message_to_thread',
    'create_thread', 'fork_thread', 'set_thread_title', 'set_thread_archived',
  ]))
  assert.deepEqual(tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name).sort(),
    ['list_archived_threads', 'list_threads', 'read_thread', 'wait_threads'])
  await mcp.fail('list_threads', { cursor: 'unexpected' }, /cursor/)
  await mcp.fail('list_threads', {}, /missing task metadata/, {})
  const current = await mcp.call('list_threads', {})
  assert.deepEqual(current.threads.map(entry => entry.id), [targetId, callerId])
  assert.deepEqual(current.pinnedThreads, [])
  const archive = await mcp.call('list_archived_threads', { cursor: 'previous', limit: 2 }, {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: callerId, turn_id: 'caller-turn' }),
  })
  assert.equal(archive.nextCursor, 'opaque')
  assert.deepEqual(mcp.calls, [
    ['thread/list', { archived: false, limit: 10, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], useStateDbOnly: true }],
    ['thread/list', { archived: true, cursor: 'previous', limit: 2, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], useStateDbOnly: true }],
  ])
})

test('按原生游标读取历史，文本输出按需截断并排除不透明的条目字段', { timeout: 8_000 }, async t => {
  const mcpArguments = { query: 'docs', options: { limit: 2 } }
  const dynamicArguments = { paths: ['manual/guide.md'] }
  const items = [
    { type: 'userMessage', id: 'prompt', content: [{ type: 'text', text: 'Question' }, { type: 'image', url: 'data:image/png;base64,INLINE_PAYLOAD' }] },
    { type: 'mcpToolCall', id: 'mcp', server: 'tools', tool: 'query', status: 'completed', arguments: mcpArguments, result: { concealed: 'RESULT_PAYLOAD' } },
    { type: 'dynamicToolCall', id: 'dynamic', tool: 'open', arguments: dynamicArguments, contentItems: [{ type: 'inputImage', imageUrl: 'DYNAMIC_PAYLOAD' }] },
    { type: 'commandExecution', id: 'command', command: 'status', status: 'completed', aggregatedOutput: '测试🙂output' },
    { type: 'imageGeneration', id: 'reference', fileId: 'saved-file' },
    { type: 'imageGeneration', id: 'generated', result: '图像🙂内容' },
    { type: 'functionCallOutput', id: 'delegated', name: 'send_message_to_thread', namespace: 'codex_app',
      output: [{ type: 'input_text', text: delegatedPrompt(callerId, '<a> & ' + 'x'.repeat(2200)) }] },
    agentMessage('answer', 'Answer'),
  ]
  const mcp = await standalone(t, method => ({ result: method === 'thread/read'
    ? { thread: thread(targetId, { path: 'ROLLOUT_PAYLOAD', turns: [] }) }
    : { data: [completed('turn', items)], nextCursor: 'next-turn' } }))
  const summary = await mcp.call('read_thread', { threadId: targetId })
  const summaryItems = summary.turns[0].items
  assert.deepEqual(summaryItems.find(item => item.id === 'mcp').arguments, mcpArguments)
  assert.deepEqual(summaryItems.find(item => item.id === 'dynamic').arguments, dynamicArguments)
  assert.equal(summaryItems.find(item => item.id === 'command').output, undefined)
  assert.equal(summaryItems.find(item => item.id === 'generated').result, undefined)
  assert.deepEqual(summaryItems.find(item => item.id === 'delegated').codexDelegation,
    { sourceThreadId: callerId, input: '<a> & ' + 'x'.repeat(1993) + '…' })
  const detailed = await mcp.call('read_thread', { threadId: targetId, cursor: 'next-turn', includeOutputs: true, maxOutputCharsPerItem: 3 })
  assert.deepEqual(detailed.page, { order: 'newest_first', limit: 1, hasMore: true, nextCursor: 'next-turn' })
  assert.equal(detailed.turns[0].items.at(-1).text, 'Answer')
  assert.deepEqual(detailed.turns[0].items.find(item => item.id === 'command').output,
    { text: '测试🙂', truncated: true, originalChars: 9 })
  assert.equal(detailed.turns[0].items.find(item => item.id === 'reference').fileId, 'saved-file')
  assert.deepEqual(detailed.turns[0].items.find(item => item.id === 'generated').result,
    { text: '图像🙂', truncated: true, originalChars: 5 })
  assert.doesNotMatch(JSON.stringify(detailed), /(?:INLINE|DYNAMIC|RESULT|ROLLOUT)_PAYLOAD/)
  assert.deepEqual(mcp.calls.map(([method]) => method), ['thread/read', 'thread/turns/list', 'thread/read', 'thread/turns/list'])
  assert.equal(mcp.calls.at(-1)[1].cursor, 'next-turn')
})

test('旧版历史回退保持翻页，响应压缩保留助手回答和条目游标', { timeout: 8_000 }, async t => {
  const older = completed('older', [agentMessage('prior', 'Previous answer')])
  const newest = completed('newest', [
    { id: 'question', type: 'userMessage', content: [{ type: 'text', text: '问'.repeat(3000) }] },
    agentMessage('answer', '答'.repeat(3500)),
  ])
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(targetId, { turns: params.includeTurns ? [older, newest] : [] }) } }
  })
  const result = await mcp.call('read_thread', { threadId: targetId })
  assert.equal(result.truncated, true)
  assert.equal(result.page.nextCursor, 'newest')
  assert.equal(result.turns[0].items.length, 1)
  assert.equal(result.turns[0].items[0].id, 'answer')
  assert.match(result.turns[0].items[0].text, /^答{100,}$/u)
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8000)
  const previous = await mcp.call('read_thread', { threadId: targetId, cursor: result.page.nextCursor })
  assert.equal(previous.turns[0].items[0].text, 'Previous answer')
  assert.equal(previous.page.nextCursor, null)
})

test('超长工具参数触发原生响应压缩并保留助手回答和分页游标', { timeout: 8_000 }, async t => {
  const items = [
    { type: 'mcpToolCall', id: 'mcp', arguments: { query: '长'.repeat(8000) } },
    agentMessage('answer', 'Answer'),
  ]
  const mcp = await standalone(t, method => ({ result: method === 'thread/read'
    ? { thread: thread(targetId) } : { data: [completed('turn', items)], nextCursor: 'more' } }))
  const result = await mcp.call('read_thread', { threadId: targetId })
  assert.equal(result.truncated, true)
  assert.equal(result.page.nextCursor, 'more')
  assert.deepEqual(result.turns[0].items, [agentMessage('answer', 'Answer')])
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8000)
})

test('归档列表过长时保留所有项目及下一页游标', { timeout: 8_000 }, async t => {
  const entries = Array.from({ length: 50 }, (_, index) => thread(`a0b1c2d3-e4f5-4789-a012-${String(index).padStart(12, '0')}`, {
    name: '标题'.repeat(500), preview: '摘要'.repeat(100),
  }))
  const mcp = await standalone(t, () => ({ result: { data: entries, nextCursor: 'opaque-archive-cursor' } }))
  const result = await mcp.call('list_archived_threads', { limit: 50 })
  assert.equal(result.truncated, true)
  assert.deepEqual(result.threads.map(entry => entry.id), entries.map(entry => entry.id))
  assert.equal(result.nextCursor, 'opaque-archive-cursor')
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8000)
})

test('即时等待返回任务快照，游标抑制重复结果并禁止等待自身或重复目标', { timeout: 8_000 }, async t => {
  let status = idle
  const answer = agentMessage('answer', 'Done')
  const marker = { type: 'commandExecution', id: 'command', status: 'completed' }
  const turn = completed('turn', [marker, answer])
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(params.threadId, { status }) } }
    if (method === 'thread/turns/list') return { result: { data: [turn] } }
    if (method === 'thread/items/list') return { result: { data: [{ item: answer }, { item: marker }] } }
  })
  await mcp.fail('wait_threads', { targets: [{ threadId: callerId.toUpperCase() }], timeoutMs: 0 }, /calling task/)
  await mcp.fail('wait_threads', { targets: [{ threadId: targetId }, { threadId: targetId }], timeoutMs: 0 }, /duplicate/)
  const snapshot = await mcp.call('wait_threads', { targets: [{ threadId: targetId }], timeoutMs: 0 })
  assert.deepEqual(snapshot.wake, { threadId: targetId, reason: 'turnCompleted', turnId: 'turn' })
  assert.equal(snapshot.polls[0].latestAssistantMessage.text, 'Done')
  assert.equal(snapshot.polls[0].latestToolMarker.id, 'command')
  const targets = [{ threadId: targetId, afterCursor: snapshot.polls[0].cursor }]
  const unchanged = await mcp.call('wait_threads', { targets, timeoutMs: 0 })
  assert.equal(unchanged.wake, null)
  assert.equal(unchanged.timedOut, true)
  assert.equal(unchanged.polls[0].latestAssistantMessage, null)
  status = waiting
  const action = await mcp.call('wait_threads', { targets, timeoutMs: 0 })
  assert.deepEqual(action.wake, { threadId: targetId, reason: 'actionableStatus' })
  assert.ok(mcp.calls.every(([method]) => !/resume|start/.test(method)))
})

test('等待期间的原生状态通知能在下一次轮询前唤醒任务', { timeout: 8_000 }, async t => {
  let status = active
  const { promise: firstSnapshot, resolve } = Promise.withResolvers()
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(params.threadId, { status }) } }
    if (method === 'thread/turns/list') return { result: { data: [{ id: 'turn', status: 'inProgress' }] } }
    if (method === 'thread/items/list') {
      resolve()
      return { result: { data: [] } }
    }
  })
  const result = mcp.call('wait_threads', { targets: [{ threadId: targetId }], timeoutMs: 750 })
  await firstSnapshot
  status = waiting
  mcp.notifyAppServer('thread/status/changed', { threadId: targetId, status })
  assert.deepEqual((await result).wake, { threadId: targetId, reason: 'actionableStatus' })
})

test('等待的正数预算包含 App Server 握手，零毫秒仍读取一次快照', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(params.threadId) } }
    if (method === 'thread/turns/list') return { result: { data: [] } }
  }, { initializeDelay: 250 })
  const targets = [{ threadId: targetId }]
  assert.deepEqual(await mcp.call('wait_threads', { targets, timeoutMs: 50 }), {
    timedOut: true, wake: null, polls: [], errors: [{ threadId: targetId, message: 'Timed out while reading task status' }],
  })
  assert.deepEqual(mcp.calls, [])
  const snapshot = await mcp.call('wait_threads', { targets, timeoutMs: 0 })
  assert.deepEqual(snapshot.wake, { threadId: targetId, reason: 'inactiveStatus' })
  assert.equal(snapshot.polls[0].thread.id, targetId)
})

test('分支按调用轮次或其他会话的进行中轮次排除未完成历史', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(params.threadId, { status: active }) } }
    if (method === 'thread/turns/list') return { result: { data: [{ id: 'target-turn', status: 'inProgress' }] } }
    if (method === 'thread/fork') return { result: { thread: thread('fork') } }
  })
  const source = await mcp.call('fork_thread', {}, { 'x-codex-turn-metadata': { thread_id: callerId, turn_id: 'caller-turn' } })
  const other = await mcp.call('fork_thread', { threadId: targetId })
  assert.equal(source.environment.type, 'same-directory')
  assert.equal(other.threadId, 'fork')
  const forks = mcp.calls.filter(([method]) => method === 'thread/fork').map(([, params]) => params)
  assert.deepEqual(forks.map(({ threadId, beforeTurnId, excludeTurns }) => ({ threadId, beforeTurnId, excludeTurns })), [
    { threadId: callerId, beforeTurnId: 'caller-turn', excludeTurns: true },
    { threadId: targetId, beforeTurnId: 'target-turn', excludeTurns: true },
  ])
  for (const { config } of forks) assertDelegationToolsApproved(config)
  assert.ok(mcp.calls.every(([method]) => method !== 'turn/start'))
})

test('默认模型在任务工具进程中随 Profile 改变，分叉和新建共用设置，显式指定模型优先', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, (method, params) => {
    if (method === 'config/read') return { result: { config: {} } }
    if (method === 'model/list') return { result: { data: ['first', 'second', 'original', 'manual'].map(model =>
      ({ model, serviceTiers: model === 'manual' ? [] : [{ id: 'priority', name: 'Fast' }] })) } }
    if (method === 'thread/read') return { result: { thread: thread(params.threadId, { model: 'original' }) } }
    if (method === 'thread/resume') return { result: { thread: thread(callerId), model: 'original',
      serviceTier: 'ultrafast', sandbox: { type: 'readOnly' } } }
    if (method === 'thread/start' || method === 'thread/fork') return { result: { thread: thread(targetId) } }
    if (method === 'turn/start') return { result: { turn: completed('next') } }
  })
  const set = model => writeFile(join(mcp.directory, 'web-model-default.json'),
    JSON.stringify({ selection: { model, provider: 'openai', reasoningEffort: 'high', serviceTier: 'priority' } }))
  await set('first')
  await mcp.call('fork_thread', {})
  await set('second')
  await mcp.call('create_thread', { prompt: 'Follow up' })
  const starts = mcp.calls.filter(([method]) => ['thread/fork', 'thread/start'].includes(method))
  assert.deepEqual(starts.map(([, p]) => [p.modelProvider, p.model, p.config.model_reasoning_effort]),
    [['openai', 'first', 'high'], ['openai', 'second', 'high']])
  // 分叉跟随 Profile。新建委派继承父线程的速度，但目标模型不支持 Ultrafast。
  assert.deepEqual(starts.map(([, p]) => p.serviceTier), ['priority', 'default'])
  await mcp.call('send_message_to_thread', { threadId: targetId, prompt: 'Next' })
  await mcp.call('send_message_to_thread', { threadId: targetId, prompt: 'Explicit', model: 'manual' })
  await mcp.call('send_message_to_thread', { threadId: targetId, prompt: 'Again' })
  assert.deepEqual(mcp.calls.filter(([method]) => method === 'turn/start').slice(1).map(([, p]) => [p.model, p.effort]),
    [['second', 'high'], ['manual', undefined], [undefined, undefined]])
  assert.deepEqual(mcp.calls.filter(([method]) => method === 'turn/start').slice(1).map(([, p]) => p.serviceTier),
    ['priority', 'default', 'priority'])
})

test('新建任务继承有效设置，跨会话输入使用工具输出权限及原生转义', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') return { result: { thread: thread(params.threadId,
      { status: params.threadId === targetId ? { type: 'notLoaded' } : idle }) } }
    if (method === 'thread/resume') return { result: {
      thread: thread(params.threadId), model: 'parent-model', runtimeWorkspaceRoots: ['/project', '/other'],
      serviceTier: null, approvalPolicy: 'on-request', approvalsReviewer: 'user',
      activePermissionProfile: { id: 'workspace-profile' }, sandbox: { type: 'workspaceWrite' },
    } }
    if (method === 'thread/start') return { result: { thread: thread('new-task') } }
    if (method === 'thread/name/set') return { result: {} }
    if (method === 'turn/start') return { result: { turn: completed('turn') } }
  })
  await mcp.fail('create_thread', { prompt: '问'.repeat(334) }, /maximum context budget/)
  assert.deepEqual(await mcp.call('create_thread', { prompt: 'Check <case> & report', title: ' Child ' }), { threadId: 'new-task' })
  assert.deepEqual(await mcp.call('send_message_to_thread', { threadId: targetId, prompt: 'Follow up', model: 'new-model' }), { threadId: targetId })
  const [, start] = mcp.calls.find(([method]) => method === 'thread/start')
  assertDelegationToolsApproved(start.config)
  assert.deepEqual({ ...start, config: true }, {
    cwd: '/project', projectId: 'project', modelProvider: 'openai', historyMode: 'paginated', ephemeral: false,
    model: 'parent-model', serviceTier: null, runtimeWorkspaceRoots: ['/project', '/other'],
    approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: 'workspace-profile', config: true,
  })
  assert.deepEqual(mcp.calls.find(([method]) => method === 'thread/name/set')[1], { threadId: 'new-task', name: 'Child' })
  const turns = mcp.calls.filter(([method]) => method === 'turn/start').map(([, params]) => params)
  assert.deepEqual(turns[0].input, [])
  assert.equal(turns[0].toolOutput.name, 'create_thread')
  assert.equal(turns[0].toolOutput.output,
    `<codex_delegation>\n  <source_thread_id>${callerId}</source_thread_id>\n  <input>Check &lt;case&gt; &amp; report</input>\n</codex_delegation>`)
  assert.equal(turns[1].model, 'new-model')
  assert.equal(turns[1].toolOutput.name, 'send_message_to_thread')
  const [, resume] = mcp.calls.find(([method, params]) => method === 'thread/resume' && params.threadId === targetId)
  assertDelegationToolsApproved(resume.config)
  assert.equal(resume.approvalPolicy, undefined)
  assert.equal(turns[1].approvalPolicy, undefined)
})

test('跨会话输入跳过已加载空会话的恢复，包括检查期间由其他客户端恢复的目标', { timeout: 8_000 }, async t => {
  let firstRead = true
  const racedId = 'c0b1c2d3-e4f5-4789-a012-345678901234'
  const mcp = await standalone(t, (method, params) => {
    if (method === 'thread/read') {
      const notLoaded = params.threadId === racedId && firstRead
      if (notLoaded) firstRead = false
      return { result: { thread: thread(params.threadId, { status: notLoaded ? { type: 'notLoaded' } : idle }) } }
    }
    if (method === 'thread/resume') return { error: { code: -32600, message: 'thread has no rollout' } }
    if (method === 'turn/start') return { result: { turn: completed('turn') } }
  })
  for (const threadId of [targetId, racedId]) {
    assert.deepEqual(await mcp.call('send_message_to_thread', { threadId, prompt: 'Follow up' }), { threadId })
  }
  assert.deepEqual(mcp.calls.filter(([method]) => method === 'thread/resume'), [])
})

test('改名默认使用调用者，归档禁止调用者自身，恢复仅提交目标', { timeout: 8_000 }, async t => {
  const mcp = await standalone(t, () => ({ result: {} }))
  await mcp.fail('set_thread_archived', { archived: true, threadId: callerId.toUpperCase() }, /calling task/)
  assert.deepEqual(await mcp.call('set_thread_title', { title: 'Name' }), { threadId: callerId, title: 'Name' })
  assert.deepEqual(await mcp.call('set_thread_archived', { archived: true, threadId: targetId }), { threadId: targetId, archived: true })
  assert.deepEqual(await mcp.call('set_thread_archived', { archived: false, threadId: targetId }), { threadId: targetId, archived: false })
  assert.deepEqual(mcp.calls, [
    ['thread/name/set', { threadId: callerId, name: 'Name' }], ['thread/archive', { threadId: targetId }],
    ['thread/unarchive', { threadId: targetId }],
  ])
})

test('跨目录的原生委派先核对目标权限再投递，配置不符时保留已取得的会话身份', async () => {
  const source = thread(callerId, { cwd: '/src/sub' })
  const effective = { thread: source, model: 'original', reasoningEffort: 'high',
    runtimeWorkspaceRoots: ['/src/sub', '/explicit'], approvalPolicy: 'never', approvalsReviewer: 'user',
    activePermissionProfile: { id: ':danger-full-access' }, sandbox: { type: 'dangerFullAccess' } }
  const calls = []
  let allowed = false
  let approvalPolicy = 'on-request'
  const request = async (method, params) => {
    calls.push([method, params])
    if (method === 'thread/resume') return effective
    if (method === 'permissionProfile/list') return { data: [{ id: ':danger-full-access', allowed }] }
    if (method === 'thread/start') return { ...effective, approvalPolicy, thread: thread(targetId, { cwd: params.cwd }) }
    if (method === 'turn/start') return { turn: completed('actual') }
    throw new Error(method)
  }
  const seen = []
  const create = worktree => createTask(request, { prompt: '只审查' }, caller, {}, undefined, undefined, {
    source, cwd: '/other/sub', worktree, starting() {}, submitting() { seen.push('submitting') },
    created(key) { seen.push(key) },
    select: async () => ({ model: 'original', provider: 'openai', reasoningEffort: 'high' }),
  })
  await assert.rejects(create(), /不允许/)
  assert.equal(calls.some(([m]) => m === 'thread/start'), false)
  allowed = true
  await assert.rejects(create(), /停止首次投递/)
  assert.deepEqual(seen, ['codex:' + targetId])
  assert.equal(calls.some(([m]) => m === 'turn/start'), false)
  approvalPolicy = 'never'
  const receipt = await create({ branch: 'alternate' })
  assert.equal(receipt.turnId, 'actual')
  const starts = calls.filter(([m]) => m === 'thread/start').map(([, p]) => p)
  assert.deepEqual(starts.map(p => p.projectId), [undefined, 'project'])
  assert.ok(starts.every(p => !p.runtimeWorkspaceRoots && p.cwd === '/other/sub' && p.permissions === ':danger-full-access'
    && p.approvalPolicy === 'never' && p.approvalsReviewer === 'user' && p.config.model_reasoning_effort === 'high'))
  assert.equal(calls.at(-1)[1].toolOutput.name, 'create_thread')
})

test('超长状态原因只裁剪说明，保留调用身份、状态和审查结论', () => {
  const result = serializeTaskResult({ session: callerId, turnId: 'turn', taskStatus: {
    status: 'done', verdict: 'rejected', reason: '离线变更丢失'.repeat(800),
  } })
  assert.ok(Buffer.byteLength(result) <= 8000)
  const data = JSON.parse(result)
  assert.equal(data.taskStatus.truncated, true)
  assert.equal(data.session, callerId)
  assert.equal(data.turnId, 'turn')
  assert.equal(data.taskStatus.status, 'done')
  assert.equal(data.taskStatus.verdict, 'rejected')
})
