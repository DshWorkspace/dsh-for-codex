import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import protobuf from 'protobufjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { toolUpdate } from '../src/host/acp/grok/projection.mjs'
import { grokHistory, loadReadContents } from '../src/host/acp/grok/history.mjs'
import { mutateHistory } from '../src/host/acp/history-actions.mjs'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { attachGrok } from '../src/host/acp/grok/live.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { prompt } from './support/acp-agent.mjs'
import { id, setup } from './support/grok-agent-host.mjs'

const cwd = process.cwd()
const agentId = 'fixture'

// 原生 Turn。a、b 分别运行 1 秒和 3 秒，s 是独立 Shell。
// m 达到步数上限，含 Read 和截断的 Glob。i 为普通中断，含引用文本和读取错误。
function readTurns(...ids) {
  const data = {
    'Yw==': 'CgNwd2Q=', 'bw==': 'CgNkaXI=', 'cw==': 'EgYKAWMSAW8=',
    'YTE=': 'CgpxdWVzdGlvbiBhEgFhIAFSCGJlZm9yZS1h', 'YTI=': 'CgoKCGFuc3dlciBh', 'YQ==': 'ChkKAmExEgJhMhoGdHVybi1higEGGOgHINAP',
    'YjE=': 'CgpxdWVzdGlvbiBiEgFiIAJSCGJlZm9yZS1i', 'YjI=': 'CgoKCGFuc3dlciBi', 'Yg==': 'ChkKAmIxEgJiMhoGdHVybi1iigEGGLgXIPAu',
    'bQ==': 'ChsKAmExEgJhMhIBchIBZ4oBChAEGOgHINAPMAI=',
    'cg==': 'EihCJgoNCgcvd29yay9hEAIYAhIVChMKCXR3bwp0aHJlZSAEQgQIAhAD',
    'Zw==': 'EiUiIwoNCgUvd29yaxIEKi5qcxISChAaBGEuanMaBGIuanMgCSgB',
    'aQ==': 'ChcKAmIxEgFoEgFligEKEAQYuBcgiCcwAQ==',
    'aA==': 'EhRCEgoJCgcvd29yay9iEgUKA1IBdA==', 'dA==': Buffer.from('引用的文本').toString('base64'),
    'ZQ==': 'Eh9CHQoJCgcvd29yay9jEhASDgoMZmlsZSBtaXNzaW5n',
  }
  const peer = { caps: [], async call(method, { blobIds }) {
    assert.equal(method, 'GetSessionBlobs')
    return { blobs: blobIds.map(blobId => ({ blobId, data: data[blobId] })) }
  } }
  return grokHistory(peer, id, { turns: ids.map(key => Buffer.from(key).toString('base64')) })
}

test('Grok 附着时分批补齐单轮长历史，乱序和部分返回不改变重放顺序', { timeout: 8000 }, async t => {
  // Turn.agent 引用一条输入和 129 个不同的 Step，末尾再次引用首个 Step。
  const turn = protobuf.Writer.create().uint32(10).fork().uint32(10).string('u')
  const data = { 'dQ==': 'CgFB' }
  const steps = Array.from({ length: 129 }, (_, i) => 'step-' + i)
  for (const text of steps) {
    turn.uint32(18).string(text)
    data[Buffer.from(text).toString('base64')] = protobuf.Writer.create()
      .uint32(10).fork().uint32(10).string(text).ldelim().finish().toString('base64')
  }
  data['dA=='] = turn.uint32(18).string(steps[0]).ldelim().finish().toString('base64')
  const checkpoints = { [id]: { checkpoint: { conversationState: { turns: ['dA=='] } } } }
  const { watch, requests } = await setup(t, { checkpoints, getBlobs(blobIds) {
    return blobIds.slice(0, 40).reverse().map(blobId => ({ blobId, data: data[blobId] }))
  } })
  const next = await watch(id)
  const state = await next(s => s.status === 'unavailable' || s.log.some(e => e.update?.content?.text === '第一段'))
  const batches = requests.filter(req => req.method === 'GetSessionBlobs').map(req => req.params.blobIds)
  assert.deepEqual(batches.map(batch => batch.length), [1, 64, 24, 64, 24, 2])
  assert.deepEqual(batches[2], batches[1].slice(40))
  const replay = state.log.filter(entry => entry.replay)
  assert.equal(replay[0].content[0].text, 'A')
  assert.deepEqual(replay.slice(1).map(e => e.update.content.text), [...steps, steps[0]])
})

test('Grok 必要引用只补缺项，无法继续补齐时报告历史不完整', async t => {
  const calls = []
  const peer = { caps: ['agent_host_list_session_turns.v1'], async call(method, { blobIds }) {
    if (method === 'ListSessionTurns') return { page: { blobs: [{ blobId: 'dA==', data: 'CgYKAQESAQI=' }] } }
    calls.push(blobIds)
    // 重复返回已缓存的输入，缺失的步骤始终没有返回。
    return { blobs: [{ blobId: 'AQ==', data: 'CgFB' }] }
  } }
  await assert.rejects(grokHistory(peer, id, { turns: ['dA=='] }, undefined, t.signal),
    { status: 409, message: /历史不完整/ })
  assert.deepEqual(calls, [['AQ==', 'Ag=='], ['Ag==']])
})

test('Grok 可选 Read 正文整批缺失时仍读取后续批次并复用缓存', async t => {
  const reads = Array.from({ length: 65 }, (_, i) => ({ contentBlobId: String(i) }))
  reads.push({ contentBlobId: '64' }, { contentBlobId: 'cached' })
  const calls = []
  const peer = { async call(method, { blobIds }) {
    calls.push(blobIds)
    return { blobs: blobIds.includes('64') ? [{ blobId: '64', data: 'QQ==' }] : [] }
  } }
  await loadReadContents(peer, id, reads, t.signal, new Map([['cached', 'Qg==']]))
  assert.deepEqual(calls.map(batch => batch.length), [64, 1])
  assert.ok(reads.slice(0, 64).every(read => read.content === undefined))
  assert.deepEqual(reads.slice(64).map(read => read.content), ['A', 'A', 'B'])
})

test('Grok 补取期间取消后不再请求后续批次，也不把取消当作可选内容缺失', async () => {
  const stop = new AbortController()
  const reads = Array.from({ length: 65 }, (_, i) => ({ contentBlobId: String(i) }))
  let calls = 0
  const peer = { async call(method, params, signal) {
    assert.equal(signal, stop.signal)
    calls++
    stop.abort()
    return { blobs: [] }
  } }
  await assert.rejects(loadReadContents(peer, id, reads, stop.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('Grok 近期预览交付后取消，不再请求更早的历史页', async () => {
  const stop = new AbortController()
  const turns = Array(33).fill('dA==')
  let pages = 0
  const peer = { caps: ['agent_host_list_session_turns.v1'], async call(method) {
    assert.equal(method, 'ListSessionTurns')
    pages++
    return { page: { nextCursor: 'older', blobs: [
      { blobId: 'dA==', data: 'CgMKAXU=' }, { blobId: 'dQ==', data: 'CgFB' },
    ] } }
  } }
  await assert.rejects(grokHistory(peer, id, { turns }, undefined, stop.signal, preview => {
    assert.equal(preview.length, 32)
    stop.abort()
  }), { name: 'AbortError' })
  assert.equal(pages, 1)
})

test('Grok 逐轮区分步数上限和普通中断，重放时保留原生停止语义', async () => {
  const log = await readTurns('m', 'i')
  const ends = projectAcpEvents(log, 'idle', agentId, new Map(), cwd, { agentHost: true })
    .filter(({ event }) => event.type === 'turn/end').map(({ event }) => event.data)
  assert.deepEqual(ends.map(end => [end.reason.kind, end.acpInterruptReason]),
    [['aborted', 'max_steps'], ['aborted', undefined]])
  assert.deepEqual(log.filter(entry => entry.kind === 'done').map(entry => entry.stopReason), ['cancelled', 'cancelled'])
})

test('Grok Read 和 Glob 的实时及历史回执产生相同的文件范围、结果、错误和截断信息', async () => {
  const history = await readTurns('m', 'i')
  const calls = [
    { readToolCall: { args: { path: '/work/a', offset: 2, limit: 2 }, result: { success: {
      content: 'two\nthree', totalLines: 4, readRange: { startLine: 2, endLine: 3 },
    } } } },
    { globToolCall: { args: { targetDirectory: '/work', globPattern: '*.js' },
      result: { success: { files: ['a.js', 'b.js'], totalFiles: 9, clientTruncated: true } } } },
    { readToolCall: { args: { path: '/work/b' }, result: { success: { content: '引用的文本' } } } },
    { readToolCall: { args: { path: '/work/c' }, result: { error: { errorMessage: 'file missing' } } } },
  ]
  const live = calls.flatMap((call, index) => [false, true].map(done => ({
    kind: 'update', time: index, update: toolUpdate(call, done, String(index)),
  })))
  for (const log of [history, live]) {
    const events = projectAcpEvents(log, 'idle', agentId, new Map(), cwd, { agentHost: true })
    const inputs = events.filter(({ event }) => event.type === 'tool/call').map(({ event }) =>
      [event.data.name, JSON.parse(event.data.arguments)])
    assert.deepEqual(inputs, [['read', { file_path: '/work/a', offset: 2, limit: 2 }],
      ['glob', { path: '/work', pattern: '*.js' }], ['read', { file_path: '/work/b' }], ['read', { file_path: '/work/c' }]])
    const results = events.filter(({ event }) => event.type === 'tool/result').map(({ event }) => event.data)
    assert.deepEqual(results[0].meta.lines, [{ number: 2, text: 'two' }, { number: 3, text: 'three' }])
    assert.match(results[0].message.content[0].text, /two\nthree/)
    assert.deepEqual(results[1].meta, { shape: 'paths', paths: ['a.js', 'b.js'], total: 9, truncated: true })
    assert.match(results[1].message.content[0].text, /a\.js\nb\.js/)
    assert.equal(results[2].message.content[0].text, '引用的文本')
    assert.equal(results[3].message.isError, true)
    assert.equal(results[3].message.content[0].text, 'file missing')
  }
})

test('Grok Glob 空结果、错误和截断都不伪造文件，Read 不把受限内容当成空文件', () => {
  const log = [
    { globToolCall: { args: { globPattern: '*.md' }, result: { success: {} } } },
    { globToolCall: { args: { globPattern: '*.md' }, result: { error: { error: 'not permitted' } } } },
    { globToolCall: { args: { globPattern: '*' }, result: { success: { files: ['a'], totalFiles: 1, ripgrepTruncated: true } } } },
    { readToolCall: { args: { path: '/work/large' }, result: { success: {
      exceededLimit: true, totalLines: 3, readRange: { startLine: 1, endLine: 1 },
    } } } },
  ].map((call, index) => ({ kind: 'update', time: 1, update: toolUpdate(call, true, String(index)) }))
  const results = projectAcpEvents(log, 'idle', agentId, new Map(), cwd, { agentHost: true })
    .filter(({ event }) => event.type === 'tool/result').map(({ event }) => event.data)
  assert.deepEqual(results[0].meta, { shape: 'paths', paths: [], total: 0, truncated: false })
  assert.ok(results[1].message.isError)
  assert.equal(results[1].message.content[0].text, 'not permitted')
  assert.equal(results[2].meta.truncated, true)
  assert.match(results[3].message.content[0].text, /读取上限/)
  assert.equal(results[3].meta, undefined)
})

test('Grok 实时 Read 只读取关联文本，未返回引用时仍能查看其余历史', async t => {
  const { watch, push, requests } = await setup(t)
  const next = await watch(id)
  await next(state => state.log.some(entry => entry.update?.content?.text === '第一段'))
  const send = (callId, success) => push('AttachSession', { interactionUpdate: { toolCallCompleted: {
    callId, toolCall: { readToolCall: { args: { path: '/work/a' }, result: { success } } },
  } } })
  send('file', { contentBlobId: 'ZmlsZQ==', relatedCursorRules: ['private'] })
  send('missing', { contentBlobId: 'bWlzc2luZw==' })
  push('AttachSession', { turnSettled: { turnId: 'external' } })
  const { log } = await next(state => state.status === 'idle')
  const results = log.filter(entry => entry.update?.toolCallId).map(entry => entry.update)
  assert.equal(results[0].rawOutput, 'saved text')
  assert.match(results[1].rawOutput, /未返回/)
  assert.doesNotMatch(JSON.stringify(results), /private|contentBlobId/)
  assert.equal(requests.filter(req => req.method === 'GetSessionBlobs').length, 2)
})

test('Grok 实时步数上限经过会话结算仍保留原因，不接受其他轮次的结算', async t => {
  const { watch, push } = await setup(t)
  const next = await watch(id)
  await next(state => state.log.some(entry => entry.update?.content?.text === '第一段'))
  const outcome = 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED'
  push('AttachSession', { turnSettled: { turnId: 'other', outcome } })
  push('AttachSession', { turnSettled: { turnId: 'external', outcome,
    stopReason: 'AGENT_HOST_TURN_STOP_REASON_MAX_STEPS_REACHED' } })
  const { log } = await next(state => state.status === 'idle')
  assert.equal(log.at(-1).stopReason, 'cancelled')
  assert.equal(projectAcpEvents(log, 'idle', agentId).at(-1).event.data.acpInterruptReason, 'max_steps')
})

test('Grok 独立命令前后的回答只取所属运行的计时、模式和分支位置', async () => {
  const capabilities = { agentHost: true }
  const log = await readTurns('s', 'a', 's', 'b')
  const entries = projectAcpEvents(log, 'idle', agentId, new Map(), cwd, capabilities)
  const { codexStats, codexTurnEnvironments } = acpProjections({ log, capabilities, status: 'idle' })
  const answers = []
  let key
  for (const { event: { type, data } } of entries) {
    if (type === 'turn/start') key = data.codexTurnId
    if (type === 'tool/call') assert.equal(codexStats.byTurn.get(key)?.durationMs, undefined)
    if (type === 'assistant/message') {
      answers.push([data.message.content[0].text, codexStats.byTurn.get(key)?.durationMs, codexTurnEnvironments.get(key)?.workMode])
    }
  }
  assert.deepEqual(answers, [['answer a', 1000, 'default'], ['answer b', 3000, 'ask']])
  assert.equal(entries.filter(row => row.event.type === 'user/message').length, 2)
  const a = acpHistoryTurns(log, capabilities).find(turn => turn.requestId === 'a')
  assert.equal(a.fork?.baseHistoryBlobId, undefined)
})

test('Grok 末轮之后追加独立命令时，过期的回复分支不能变成整会话分支', async t => {
  const capabilities = { agentHost: true, sessionCapabilities: { fork: {} } }
  const log = await readTurns('a')
  const record = { info: { sessionId: id, cwd }, snapshot: { log } }
  const [turn] = acpHistoryTurns(log, capabilities)
  const transport = { ready: capabilities, read: () => readTurns('a', 's'), agent: { request: assert.fail } }
  await assert.rejects(mutateHistory(transport, record, {
    action: 'fork', turn: 0, turnCount: 1, anchor: turn.fork,
  }, t.signal), { status: 409 })
})

test('原生空草稿没有观察者时释放明细流，再次打开保留身份和已选模式', { timeout: 12000 }, async t => {
  const { action, json, watch, watches, requests } = await setup(t, { managed: true })
  const { session: { sessionId } } = await action({ action: 'new', cwd, defaults: { mode: 'plan' } })
  const closed = ['AttachSession', 'WatchSessionTurnLifecycle', 'WatchSessionInteractions', 'WatchSessionBackgroundWork']
  // 创建后网页可以在开始观察之前离开。不要依赖另一个视图的关闭事件。
  await json('sessions', { agentId })
  await Promise.all(closed.map(method => once(watches.get(method), 'close')))
  assert.ok(!watches.get('WatchSessions').closed)
  const next = await watch(sessionId)
  const restored = await next(state => state.status === 'idle')
  const listed = await json('sessions', { agentId })
  assert.equal(listed.sessions[0].sessionId, sessionId)
  assert.ok(closed.every(method => !watches.get(method).closed))
  assert.equal(restored.info.blank, true)
  assert.equal(restored.configOptions.find(option => option.id === 'mode').currentValue, 'plan')
  assert.equal(requests.filter(req => req.method === 'CreateSession').length, 1)
  assert.equal(requests.filter(req => req.method === 'AttachSession').length, 2)
})

async function runningGrok(t, call) {
  const record = new AcpSession({ sessionId: id, cwd }, () => {})
  const peer = {
    call,
    async *watch(method, params, signal) {
      if (method === 'AttachSession') {
        yield { conversationState: {} }
        yield { turnStarted: { turnId: 'running' } }
      }
      await once(signal, 'abort')
    },
  }
  await record.open({ signal: t.signal, ready: { agentHost: true },
    attach: session => attachGrok(session, peer, t.signal, 'web', async () => {}, session.nativeInputs) })
  return record
}

test('Grok 插话绑定当前运行，保留图片且重试只送一次，排队回执遵循原生结果', async t => {
  const sent = []
  const record = await runningGrok(t, async (method, params) => {
    if (method === 'ListQueuedTurns') return {}
    assert.equal(method, 'SendAction')
    sent.push(params)
    if (sent.length === 1) return { turnId: 'running', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_STEERED' }
    if (sent.length === 2) return { turnId: 'next', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' }
    if (sent.length === 3) return { turnId: 'other', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_STEERED' }
    return { turnId: 'other', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED' }
  })
  const blocks = [{ type: 'text', text: '补充' }, { type: 'image', mimeType: 'image/png', data: 'YWJj' }]
  await Promise.all([record.prompt('one', blocks, 'steer'), record.prompt('one', blocks, 'steer')])
  assert.equal(sent.length, 1)
  const { injectionId, expectedRunId, userContext } = sent[0].action.injectContextAction
  assert.equal(injectionId, 'one')
  assert.equal(expectedRunId, 'running')
  assert.equal(userContext.userMessage.messageId, 'one')
  assert.equal(userContext.userMessage.text, '补充')
  assert.equal(userContext.userMessage.selectedContext.selectedImages[0].data, 'YWJj')
  assert.equal(sent[0].delivery, undefined)
  assert.equal(sent[0].clientInstanceId, 'web')
  assert.equal(record.nativeSession.pending, undefined)
  await record.prompt('two', blocks, 'steer')
  assert.deepEqual(record.nativeSession.pending, { turnId: 'next', requestId: 'two' })
  await assert.rejects(record.prompt('three', blocks, 'steer'), { status: 409 })
  await assert.rejects(record.prompt('four', blocks, 'steer'), { status: 409 })
  assert.equal(sent.length, 4)
  assert.equal(record.snapshot.log.some(entry => entry.kind === 'steer'), false)
})

test('Grok 转插话保留原生上下文，明确拒绝时恢复队列，回执不明时不自动重发', async t => {
  const userMessage = { text: '终端输入', messageId: 'input', selectedContext: { extraContext: ['引用正文'] } }
  const row = { turnId: 'queued', action: { userMessageAction: { userMessage } } }
  let revision = 1, attempts = 0
  const record = await runningGrok(t, async (method, params) => {
    if (method === 'ListQueuedTurns') return { turns: [structuredClone(row)], queueRevision: revision }
    if (method === 'HoldQueuedTurn') {
      assert.equal(params.turnId, row.turnId)
      row.held = params.held
      revision++
      return { applied: true }
    }
    assert.equal(method, 'SendAction')
    assert.equal(row.held, true)
    assert.equal(params.replaceQueuedTurnId, undefined)
    assert.equal(params.delivery, undefined)
    assert.deepEqual(params.action.injectContextAction, {
      injectionId: 'input', expectedRunId: 'running', userContext: { userMessage },
    })
    if (++attempts === 1) throw Object.assign(new Error('rejected'), { code: 'failed_precondition' })
    throw new Error('lost reply')
  })
  await record.nativeSession.refreshQueue()
  const steer = () => record.changeQueue(record.snapshot.queue[0].itemId, { kind: 'steer' })
  await assert.rejects(steer(), /rejected/)
  assert.equal(row.held, false)
  assert.equal(record.snapshot.queue[0].itemId, '["queued",3]')
  await assert.rejects(steer(), /核对/)
  assert.equal(row.held, true)
  await assert.rejects(steer(), /暂停/)
  assert.equal(attempts, 2)
})

test('Grok 转插话期间终端改写待发项，不能投递旧正文或删除新正文', async t => {
  const userMessage = { text: '旧正文', messageId: 'input' }
  const row = { turnId: 'queued', action: { userMessageAction: { userMessage } } }
  let revision = 1
  const sent = []
  const record = await runningGrok(t, async (method, params) => {
    if (method === 'ListQueuedTurns') return { turns: [structuredClone(row)], queueRevision: revision }
    if (method === 'HoldQueuedTurn') {
      if (revision === 1) userMessage.text = '新正文'
      row.held = params.held
      revision++
      return { applied: true }
    }
    sent.push(method)
    userMessage.text = '再次修改'
    return { turnId: 'running', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_STEERED' }
  })
  await record.nativeSession.refreshQueue()
  const steer = () => record.changeQueue(record.snapshot.queue[0].itemId, { kind: 'steer' })
  await assert.rejects(steer(), /队列已变化/)
  assert.deepEqual(sent, [])
  assert.equal(record.snapshot.queue[0].content[0].text, '新正文')
  await assert.rejects(steer(), /已接收消息/)
  assert.deepEqual(sent, ['SendAction'])
  assert.equal(record.snapshot.queue[0].content[0].text, '再次修改')
})

test('Grok 只释放明确拒绝的提交附件，断线后仍保护未确认的投递', async t => {
  const record = new AcpSession({ sessionId: id, cwd }, () => {})
  let code = 'invalid_argument'
  const peer = {
    async *watch(method, params, signal) {
      if (method === 'AttachSession') yield { conversationState: {} }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    },
    async call(method) {
      if (method === 'ListQueuedTurns') return {}
      assert.equal(method, 'SendAction')
      throw Object.assign(new Error(code), { code })
    },
  }
  await record.open({ signal: t.signal, ready: { agentHost: true },
    attach: session => attachGrok(session, peer, t.signal, undefined, async () => {}, session.nativeInputs) })
  const blocks = [{ type: 'image', mimeType: 'image/png', data: 'AA==' }]
  await assert.rejects(record.prompt('request', blocks), { code })
  assert.equal(record.nativeInputs.size, 0)
  code = 'ECONNRESET'
  await assert.rejects(record.prompt('request', blocks), { code })
  assert.equal(record.nativeInputs.get('request'), blocks)
  await assert.rejects(record.prompt('request', blocks), { status: 409 })
})

test('Grok 回退和原生改写只回收被撤销的已确认输入，保留附件复用和提交去重', async t => {
  const record = new AcpSession({ sessionId: id, cwd }, () => {})
  let rewound = false
  const sent = []
  const peer = {
    async *watch(method, params, signal) {
      if (method === 'AttachSession') yield { conversationState: {} }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    },
    async call(method, params) {
      if (method === 'ListQueuedTurns') return {}
      assert.equal(method, 'SendAction')
      const { messageId } = params.action.userMessageAction.userMessage
      sent.push(messageId)
      if (messageId === 'unknown') throw new Error('offline')
      return { deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' }
    },
  }
  const transport = { signal: t.signal, ready: { agentHost: true },
    attach: session => attachGrok(session, peer, t.signal, undefined, async () => {}, session.nativeInputs),
    agent: { async request(method) { assert.equal(method, '_session/rewind'); return { rewound } } } }
  await record.open(transport)
  const image = [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(1024 * 1024) }]
  for (const requestId of ['keep', 'remove', 'steer']) {
    await record.prompt(requestId, image)
    record.nativeEntry({ kind: requestId === 'steer' ? 'steer' : 'prompt', requestId, content: image, before: requestId, time: 1 })
  }
  await assert.rejects(record.prompt('unknown', image), /offline/)
  const rewind = () => mutateHistory(transport, record, { action: 'rewind', turn: 1, turnCount: 2,
    anchor: { cursorId: 'remove' }, text: '修改', requestId: 'edited' }, t.signal)
  await assert.rejects(rewind(), /拒绝/)
  assert.equal(record.nativeInputs.size, 4)
  rewound = true
  await rewind()
  assert.deepEqual([...record.nativeInputs.keys()], ['keep', 'unknown', 'edited'])
  assert.equal(record.nativeInputs.get('edited')[1], image[0])
  await record.prompt('remove', image)
  assert.equal(sent.filter(value => value === 'remove').length, 1)
  record.applyHistory(transport, [])
  assert.deepEqual([...record.nativeInputs.keys()], ['unknown', 'edited'])
  await assert.rejects(record.prompt('unknown', image), { status: 409 })
})

test('Grok 队列移除确认后释放原始附件，保留提交去重，移除失败时仍能读取', async t => {
  const record = new AcpSession({ sessionId: id, cwd }, () => {})
  let queue = [], sent = 0, fail = true
  const peer = {
    async *watch(method, params, signal) {
      if (method === 'AttachSession') yield { conversationState: {} }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    },
    async call(method, params) {
      if (method === 'SendAction') {
        sent++
        queue = [{ turnId: 'queued', action: params.action }]
        return { turnId: 'queued' }
      }
      if (method === 'ListQueuedTurns') return { turns: queue, queueRevision: 1 }
      assert.equal(method, 'CancelQueuedTurn')
      if (fail) throw new Error('refused')
      queue = []
    },
  }
  await record.open({ signal: t.signal, ready: { agentHost: true },
    attach: session => attachGrok(session, peer, t.signal, undefined, async () => {}, session.nativeInputs) })
  const blocks = [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(1024 * 1024) }]
  await record.prompt('request', blocks)
  await record.nativeSession.refreshQueue()
  const remove = () => record.changeQueue(record.snapshot.queue[0].itemId, { kind: 'remove' })
  await assert.rejects(remove(), /refused/)
  assert.equal(record.nativeInputs.get('request'), blocks)
  fail = false
  await remove()
  assert.deepEqual(record.snapshot.queue, [])
  assert.equal(record.nativeInputs.size, 0)
  await record.prompt('request', blocks)
  assert.equal(sent, 1)
})

test('Grok 连续无命中搜索不重新拉取历史，同时间戳的目录通知只使目标失效', { timeout: 8000 }, async t => {
  const catalog = Array.from({ length: 60 }, (_, i) => ({
    sessionId: 'row-' + i, workspace: { workspacePaths: [cwd] }, status: 'AGENT_HOST_SESSION_STATUS_IDLE',
    updatedAt: '2026-12-19T20:00:00Z', ...(i >= 6 && { lastTurnOutcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' }),
  }))
  const checkpoints = Object.fromEntries(catalog.slice(6).map(({ sessionId }) =>
    [sessionId, { checkpoint: { conversationState: { turns: ['dA=='] } } }]))
  const { action, requests, fetch, push } = await setup(t, { catalog, checkpoints })
  const reader = (await fetch('watch', { agentId, catalog: 1 })).body.getReader()
  t.after(() => reader.cancel())
  await reader.read()
  async function search() {
    requests.length = 0
    const result = await action({ action: 'search', query: 'missing' })
    assert.deepEqual(result.items, [])
    return requests.filter(row => row.method === 'ReadSession').map(row => row.params.sessionId)
  }
  assert.equal((await search()).length, 60)
  t.diagnostic('首次搜索 RPC ' + requests.length)
  assert.deepEqual(await search(), [])
  assert.equal(requests.length, 0)
  push('WatchSessions', { updated: { session: { ...catalog[10], lastEventId: 'new' } } })
  await reader.read()
  assert.deepEqual(await search(), ['row-10'])
})

test('Grok 冷启动只把确认没有轮次的空闲会话当草稿，外部首发后恢复历史', async t => {
  const idle = { workspace: { workspacePaths: [cwd] }, status: 'AGENT_HOST_SESSION_STATUS_IDLE',
    updatedAt: '2026-12-19T20:00:00Z' }
  const catalog = [
    { ...idle, sessionId: 'empty' },
    { ...idle, sessionId: 'done', lastTurnOutcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' },
    { ...idle, sessionId: 'running', runningTurnId: 'active' },
    { ...idle, sessionId: 'pending', queueRevision: 2 },
    { ...idle, sessionId: 'fork' },
    { ...idle, sessionId: 'unknown' },
  ]
  const checkpoints = { fork: { checkpoint: { conversationState: { turns: ['ref'] } } },
    unknown: { code: 'unavailable', message: 'unavailable' } }
  const queued = { pending: [{ turnId: 'held' }] }
  const { json, requests, schedule } = await setup(t, { catalog, checkpoints, queued })
  const list = async () => (await json('sessions', { agentId })).sessions
  const rows = await list()
  assert.equal(rows.length, catalog.length)
  assert.deepEqual(rows.filter(row => row.blank).map(row => row.sessionId), ['empty'])
  assert.equal(requests.filter(req => req.method === 'ReadSession' && req.params.sessionId === 'empty').length, 1)
  assert.ok(!requests.some(req => req.method === 'ReadSession' && ['done', 'running'].includes(req.params.sessionId)))
  assert.ok(!requests.some(req => ['GetSessionBlobs', 'AttachSession', 'DeleteSession'].includes(req.method)))
  await assert.rejects(schedule.validate('acp:fixture:empty', t.signal), /空白会话/)
  catalog[0] = { ...catalog[0], lastEventId: '2', runningTurnId: 'external' }
  assert.equal((await list()).find(row => row.sessionId === 'empty').blank, false)
})

test('Grok 恢复的草稿在首条消息被接收后立即退出草稿并记录投递身份', async t => {
  const catalog = [{ sessionId: id, workspace: { workspacePaths: [cwd] }, status: 'AGENT_HOST_SESSION_STATUS_IDLE' }]
  const { json, watch, action } = await setup(t, { catalog, managed: true })
  await json('sessions', { agentId })
  const next = await watch(id)
  assert.equal((await next(state => state.status === 'idle')).info.blank, true)
  await action(prompt(id, 'first', 'hello'))
  const [saved] = (await json('sessions', { agentId })).sessions
  assert.equal(saved.blank, false)
  assert.equal(saved.firstPromptId, 'first')
})

test('外部 Grok 只为实际回显的网页首条正文拟标题，并同步到会话和目录', { timeout: 8000 }, async t => {
  const { action, watch, json, requests, push } = await setup(t, { getTitle: () => ({ title: '生成的标题' }) })
  const { session: { sessionId } } = await action({ action: 'new', cwd })
  const next = await watch(sessionId)
  const input = prompt(sessionId, 'first', '请分析')
  input.content.push({ type: 'image', mimeType: 'image/png', data: 'YWJj' }, { type: 'text', text: '这张图' })
  await action(input)
  await next(state => state.queue.length === 1)
  assert.ok(!requests.some(req => req.method === 'GetSessionTitle'))
  const userMessage = requests.find(req => req.method === 'SendAction').params.action.userMessageAction.userMessage
  push('AttachSession', { turnStarted: { turnId: 'queued' } })
  push('AttachSession', { interactionUpdate: { userMessageAppended: { userMessage } } })
  await next(state => state.info.title === '生成的标题')
  assert.deepEqual(requests.filter(req => req.method === 'GetSessionTitle').map(req => req.params),
    [{ sessionId, firstPrompt: '请分析这张图' }])
  assert.deepEqual(requests.filter(req => req.method === 'SetSessionTitle').map(req => req.params),
    [{ sessionId, title: '生成的标题' }])
  assert.equal((await json('sessions', { agentId })).sessions[0].title, '生成的标题')
})

test('Grok 拟标题期间手动改名优先，生成请求不会阻塞消息流', { timeout: 8000 }, async t => {
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const { action, watch, json, requests, push } = await setup(t, { getTitle() {
    started.resolve()
    return result.promise
  } })
  const { session: { sessionId } } = await action({ action: 'new', cwd })
  const next = await watch(sessionId)
  await action(prompt(sessionId, 'first', '分析这个项目'))
  push('AttachSession', { turnStarted: { turnId: 'queued' } })
  push('AttachSession', { interactionUpdate: { userMessageAppended: { userMessage: { messageId: 'first' } } } })
  await started.promise
  push('AttachSession', { interactionUpdate: { textDelta: { text: '正在分析' } } })
  await next(state => state.log.at(-1)?.update?.content?.text === '正在分析')
  await action({ action: 'rename', sessionId, title: '手动标题' })
  result.resolve({ title: '迟到的自动标题' })
  await next(state => state.info.title === '手动标题')
  await action(prompt(sessionId, 'follow-up', '继续'))
  assert.equal((await json('sessions', { agentId })).sessions[0].title, '手动标题')
  assert.deepEqual(requests.filter(req => req.method === 'SetSessionTitle').map(req => req.params.title), ['手动标题'])
})

test('受管 Grok 等待 CLI 交付订阅登录后只用原生接口创建会话', { timeout: 8000 }, async t => {
  const { action, requests, cli } = await setup(t, { managed: true })
  const { session } = await action({ action: 'new', cwd })
  assert.deepEqual(requests.filter(req => req.method === 'CreateSession').map(req => req.params.sessionId), [session.sessionId])
  assert.deepEqual((await cli.messages()).map(entry => entry.method), ['spawn', 'initialize', 'list'])
})

test('原生 Grok 只允许选择目录内的 Grok 系列，切换模型同步默认档位和已确认的会话权限', { timeout: 8000 }, async t => {
  const { watch, action, requests } = await setup(t, { managed: true })
  const { session: { sessionId } } = await action({ action: 'new', cwd, defaults: { model: 'composer-2.5' } })
  const next = await watch(sessionId)
  const option = (state, id) => state.configOptions.find(item => item.id === id)
  const initial = await next(state => state.status === 'idle')
  assert.equal(option(initial, 'model').currentValue, 'default')
  assert.deepEqual(option(initial, 'model').options.map(item => item.value), ['grok-4.7', 'grok-4.5'])
  const set = (configId, value, status) => action({ action: 'config', sessionId, configId, value }, status)
  await set('model', 'claude', 409)
  await set('model', 'default', 409)
  assert.equal(requests.some(req => req.method === 'SetSessionModel'), false)
  await set('model', 'grok-4.7')
  const selected = await next(state => option(state, 'model')?.currentValue === 'grok-4.7')
  assert.equal(option(selected, 'reasoning_effort').currentValue, 'high')
  await set('reasoning_effort', 'low')
  await set('grok-approval', 'always-approve')
  const approved = await next(state => option(state, 'grok-approval')?.currentValue === 'always-approve')
  assert.equal(option(approved, 'grok-approval').confirmed, true)
  assert.equal(option(approved, 'reasoning_effort').currentValue, 'low')
  const { permissions } = requests.filter(req => req.method === 'PushAgentHostSessionPermissions').at(-1).params
  assert.equal(permissions.promptWorkspaceWrites, false)
  assert.equal(permissions.userConfiguredPolicy.networkAccess, false)
  await set('model', 'grok-4.5')
  assert.equal(option(await next(state => option(state, 'model')?.currentValue === 'grok-4.5'), 'reasoning_effort'), undefined)
})

test('外部 Grok 缺少订阅凭据时明确报告登录状态，不切换来源或创建会话', async t => {
  const { action, requests } = await setup(t, { signedIn: false })
  const { error } = await action({ action: 'new', cwd }, 503)
  assert.match(error, /未取得登录凭据/u)
  assert.equal(requests.some(req => req.method === 'CreateSession' || req.method === 'UpdateDaemonAuth'), false)
})

test('Grok 目录响应交付后立即取消读取不会中断共享连接', async t => {
  const { fetch, json, requests } = await setup(t)
  const read = new AbortController()
  const response = await fetch('sessions', { agentId }, { signal: read.signal })
  read.abort()
  assert.equal(response.status, 200)
  assert.equal((await json('sessions', { agentId })).sessions[0].sessionId, id)
  assert.equal(requests.filter(req => req.method === 'RegisterAgentHostClient').length, 1)
})

test('原生附着保留共用事件编号的状态及消息，两处观察只订阅一次，按原轮次停止', { timeout: 8000 }, async t => {
  const { watch, action, requests, push } = await setup(t)
  const a = await watch(id)
  const b = await watch(id)
  const first = await a(v => v.log.some(entry => entry.update?.content?.text === '第一段'))
  assert.equal(first.status, 'running')
  assert.equal(acpHistoryTurns(first.log)[0].content[0].text, 'terminal')
  push('AttachSession', { eventId: '6', interactionUpdate: { textDelta: { text: '第二段' } } })
  const next = await b(v => v.log.some(entry => entry.update?.content?.text === '第二段'))
  assert.equal(acpHistoryTurns(next.log).length, 1)
  assert.equal(requests.filter(req => req.method === 'AttachSession').length, 1)
  await action({ action: 'cancel', sessionId: id })
  assert.deepEqual(requests.find(req => req.method === 'InterruptTurn').params, { sessionId: id, turnId: 'external' })
  assert.equal(requests.some(req => req.method === 'PushAgentHostSessionPermissions'), false)
})

test('Grok 只在所属轮次结算时采纳 turnEnded 用量，重复回执不叠加，后续缺项不沿用', { timeout: 8000 }, async t => {
  const { watch, push } = await setup(t)
  const next = await watch(id)
  await next(state => state.log.some(entry => entry.update?.content?.text === '第一段'))
  const emit = event => push('AttachSession', event)
  const usage = { inputTokens: '205', outputTokens: '45', cacheReadTokens: '60', cacheWriteTokens: '0', reasoningTokens: '7' }
  emit({ interactionUpdate: { turnEnded: { ...usage, finishReason: 'MODEL_FINISH_REASON_STOP' } } })
  emit({ turnSettled: { turnId: 'other' } })
  emit({ conversationState: { tokenDetails: { usedTokens: 250, maxTokens: 1000 } } })
  const pending = await next(state => state.log.at(-1)?.update?.sessionUpdate === 'usage_update')
  assert.equal(pending.status, 'running')
  assert.equal(acpProjections(pending).tokenUsage, undefined)
  emit({ turnSettled: { turnId: 'external' } })
  const first = await next(state => state.status === 'idle')
  assert.deepEqual(acpProjections(first).tokenUsage, {
    totalTokens: 250, uncachedInputTokens: 145, outputTokens: 45, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 7,
  })
  for (const turnId of ['missing', 'both']) {
    emit({ turnStarted: { turnId } })
    emit({ interactionUpdate: { userMessageAppended: { userMessage: { text: turnId, messageId: turnId } } } })
    if (turnId === 'both') emit({ interactionUpdate: { turnEnded: usage } })
    emit({ turnSettled: { turnId, ...(turnId === 'both' && { usage }) } })
  }
  const final = await next(state => state.status === 'idle' && state.log.filter(entry => entry.kind === 'done').length === 3)
  const { codexStats, tokenUsage } = acpProjections(final)
  assert.equal(codexStats.byTurn.get('2').usage, undefined)
  assert.equal(codexStats.byTurn.get('3').usage.outputTokens, 45)
  assert.equal(tokenUsage.totalTokens, 500)
})

test('Grok 生命周期迟到时按运行 ID 归属，重复请求只记一次，未收到首项时省略调用数', { timeout: 8000 }, async t => {
  const { watch, push } = await setup(t)
  const next = await watch(id)
  await next(state => state.status === 'running' && state.log.length >= 3)
  const lifecycle = (turnId, event) => push('WatchSessionTurnLifecycle', { lifecycle: { turnId, ...event } })
  push('AttachSession', { turnSettled: { turnId: 'external' } })
  push('AttachSession', { turnStarted: { turnId: 'second' } })
  push('AttachSession', { interactionUpdate: { userMessageAppended: { userMessage: { messageId: 'user-2', text: 'second' } } } })
  const running = await next(state => state.log.at(-1)?.requestId === 'user-2')
  assert.equal(acpProjections(running).codexTurnEnvironments.has('2'), false)
  lifecycle('external', { ttftBreakdown: { serverFirstTokenMs: 0 } })
  lifecycle('external', { gatewayRequest: { modelId: 'grok-4.5' } })
  lifecycle('external', { gatewayRequest: { modelId: 'grok-4.5', requestIndex: 0 } })
  lifecycle('second', { gatewayRequest: { modelId: 'grok-4.7', requestIndex: 2 } })
  lifecycle('external', { finished: {} })
  lifecycle('second', { finished: {} })
  push('AttachSession', { turnSettled: { turnId: 'second' } })
  const settled = await next(state => state.status === 'idle' && state.grokMetrics?.second)
  const { codexStats, codexTurnEnvironments } = acpProjections(settled)
  assert.equal(codexStats.calls, 1)
  assert.equal(codexStats.ttftTurns, 1)
  assert.equal(codexStats.byTurn.get('1').ttftMs, 0)
  assert.equal(codexStats.byTurn.get('2').calls, undefined)
  assert.deepEqual([...codexTurnEnvironments.values()], [{ cwd, model: 'grok-4.5' }, { cwd, model: 'grok-4.7' }])
})

test('Grok 原生队列投递去重，审批跟随另一端的撤销，过期队列版本不能写入', { timeout: 8000 }, async t => {
  const { watch, action, requests, push } = await setup(t)
  const next = await watch(id)
  await next(v => v.status === 'running' && v.log.length >= 3)
  await action(prompt(id, 'web', 'next'))
  await action(prompt(id, 'web', 'next'))
  const queued = await next(state => state.queue.length === 1)
  assert.equal(queued.queue[0].requestId, 'web')
  assert.equal(requests.filter(req => req.method === 'SendAction').length, 1)
  await action({ action: 'queue', sessionId: id, itemId: '["queued",1]', change: { kind: 'remove' } }, 409)
  const card = { interactionId: 'pending', turnId: 'external', execApproval: { toolCallId: 'task',
    operation: { shell: { command: 'echo ok' } } } }
  push('WatchSessionInteractions', { state: { interactions: [card] } })
  const pending = await next(state => state.permissions.length)
  assert.equal(pending.permissions[0].requestId, 'pending')
  await action({ action: 'permission', sessionId: id, requestId: 'pending', optionId: 'unknown' }, 400)
  await action({ action: 'permission', sessionId: id, requestId: 'pending', optionId: 'deny' })
  await next(state => !state.permissions.length)
  assert.deepEqual(requests.find(req => req.method === 'RespondToInteraction').params,
    { interactionId: 'pending', sessionId: id, execApproval: { approved: false } })
  push('WatchSessionInteractions', { state: { interactions: [{ ...card, interactionId: 'other' }] } })
  await next(state => state.permissions.length)
  push('WatchSessionInteractions', { state: {} })
  await next(state => !state.permissions.length)
  await action({ action: 'permission', sessionId: id, requestId: 'other', optionId: 'allow' }, 409)
  assert.equal(requests.filter(req => req.method === 'RespondToInteraction').length, 1)
})

test('Grok 网页工具把原生查询词和网址交给现有网页工具卡', () => {
  const log = [
    { webSearchToolCall: { args: { searchTerm: 'test query' } } },
    { webFetchToolCall: { args: { url: 'https://example.org/page' } } },
  ].map((call, index) => ({ kind: 'update', time: 1, update: toolUpdate(call, false, 'call-' + index) }))
  const events = projectAcpEvents(log, 'running', agentId, new Map(), cwd, { agentHost: true })
  const tools = events.filter(row => row.event.type === 'tool/call').map(row => row.event.data)
  assert.deepEqual(tools.map(tool => tool.name), ['web_search', 'web_fetch'])
  assert.equal(JSON.parse(tools[0].arguments).query, 'test query')
  assert.equal(JSON.parse(tools[1].arguments).url, 'https://example.org/page')
})

test('Grok 更新计划按原生条目合并，其他来源的工具结果不替换已有计划', () => {
  const entry = (todos, merge) => ({ kind: 'update', update: toolUpdate({ toolCallId: randomUUID(),
    updateTodosToolCall: { args: { todos, merge } } }, true) })
  const log = [entry([{ id: 'a', content: 'A', status: 'TODO_STATUS_PENDING' },
    { id: 'b', content: 'B', status: 'TODO_STATUS_IN_PROGRESS' }], false),
  entry([{ id: 'a', content: 'A', status: 3 }], true)]
  assert.deepEqual(acpProjections({ capabilities: { agentHost: true }, log }).todos,
    [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }])
  assert.equal(acpProjections({ log }).todos, undefined)
})
