import assert from 'node:assert/strict'
import { createServer } from 'node:http2'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createAcpRuntime } from '../src/host/acp/routes.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { toolUpdate } from '../src/host/acp/grok/projection.mjs'
import { grokHistory } from '../src/host/acp/grok/history.mjs'
import { mutateHistory } from '../src/host/acp/history-actions.mjs'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { attachGrok } from '../src/host/acp/grok/live.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { acpRequests, fixtureAgent, prompt } from './support/acp-agent.mjs'

const cwd = process.cwd()
const id = 'existing'
const agentId = 'fixture'

// 三个独立的原生 Turn。a、b 分别有 1 秒和 3 秒的运行记录，s 是没有用户消息的 Shell。
function readTurns(...ids) {
  const data = {
    'Yw==': 'CgNwd2Q=', 'bw==': 'CgNkaXI=', 'cw==': 'EgYKAWMSAW8=',
    'YTE=': 'CgpxdWVzdGlvbiBhEgFhIAFSCGJlZm9yZS1h', 'YTI=': 'CgoKCGFuc3dlciBh', 'YQ==': 'ChkKAmExEgJhMhoGdHVybi1higEGGOgHINAP',
    'YjE=': 'CgpxdWVzdGlvbiBiEgFiIAJSCGJlZm9yZS1i', 'YjI=': 'CgoKCGFuc3dlciBi', 'Yg==': 'ChkKAmIxEgJiMhoGdHVybi1iigEGGLgXIPAu',
  }
  const peer = { caps: [], async call(method, { blobIds }) {
    assert.equal(method, 'GetSessionBlobs')
    return { blobs: blobIds.map(blobId => ({ blobId, data: data[blobId] })) }
  } }
  return grokHistory(peer, id, { turns: ids.map(key => Buffer.from(key).toString('base64')) })
}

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

// 真实 HTTP/2 和 Connect 帧。刻意拆开长度字段，并在同一个数据块放入同 eventId 的快照与运行通知。
function frame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

async function setup(t, { managed = false, signedIn = !managed, catalog, checkpoints, queued, interactions } = {}) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(cwd, '.runtime', 'native-'))
  const socket = join(dir, 'grok.sock')
  const owner = new AbortController()
  const cli = fixtureAgent(join(dir, 'cli.jsonl'), 'grok')
  const ctx = new Context()
  const server = createServer()
  const peers = new Set()
  const requests = []
  const watches = new Map()
  let row = { sessionId: id, workspace: { workspacePaths: [cwd] }, runningTurnId: 'external' }
  let queue = []
  const events = method => watches.get(method)
  const push = (method, value) => events(method).write(frame(value))
  server.on('session', peer => {
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
  })
  server.on('stream', async (stream, headers) => {
    const method = headers[':path'].split('/').at(-1)
    const streaming = headers['content-type'] === 'application/connect+json'
    const chunks = []
    for await (const part of stream) chunks.push(part)
    const params = JSON.parse(Buffer.concat(chunks).subarray(streaming ? 5 : 0))
    requests.push({ method, params })
    stream.respond({ ':status': 200, 'content-type': headers['content-type'] })
    const reply = data => stream.end(JSON.stringify(data))
    if (streaming) {
      watches.set(method, stream)
      if (method === 'AttachSession') {
        if (managed) return push(method, { conversationState: {} })
        const data = Buffer.concat([frame({ eventId: '3', conversationState: {} }),
          frame({ eventId: '3', turnStarted: { turnId: 'external' } }),
          frame({ eventId: '4', interactionUpdate: { userMessageAppended: { userMessage: { text: 'terminal', messageId: 'user-1' } } } }),
          frame({ eventId: '5', interactionUpdate: { textDelta: { text: '第一段' } } })])
        stream.write(data.subarray(0, 2))
        stream.write(data.subarray(2))
      } else if (method === 'WatchSessionInteractions') push(method, { snapshot: { interactions } })
      else push(method, { snapshot: method === 'WatchSessions' ? { sessions: [row] } : {} })
      return
    }
    switch (method) {
      case 'GetDaemonInfo': return reply({ processPid: process.pid, apiSchemaRevision: '1', capabilities: ['agent_host_read_session.v1'] })
      case 'RegisterAgentHostClient': return reply({})
      case 'ListSessions': return reply({ sessions: catalog ?? [row] })
      case 'ListModels':
        // 订阅登录由 CLI 在第一次带工作目录的请求中交给 daemon，握手成功并不代表已登录。
        if (!signedIn && !(await cli.messages()).some(entry => entry.method === 'list' && entry.cwd === cwd)) {
          return reply({ code: 'failed_precondition', message: 'listing models needs an access token' })
        }
        return reply({ defaultModelId: 'default', models: [
          { modelId: 'default', displayName: 'Auto' }, { modelId: 'composer-2.5' }, { modelId: 'claude' },
          { modelId: 'grok-4.7', parameters: [{ id: 'reasoning_effort', displayName: 'Effort',
            options: [{ value: 'low' }, { value: 'high' }] }],
            variants: [{ isDefaultNonMax: true, parameters: [{ id: 'reasoning_effort', value: 'high' }] }] },
          { modelId: 'grok-4.5' },
        ] })
      case 'SetSessionModel': return reply({})
      case 'CreateSession':
        row = { sessionId: params.sessionId, workspace: params.sessionOptions }
        return reply({})
      case 'PushAgentHostSessionPermissions': return reply({ accepted: true })
      case 'SetSessionPermissionMode': return reply({})
      case 'ListQueuedTurns': return reply({ turns: queued?.[params.sessionId] ?? queue, queueRevision: 2 })
      case 'RespondToInteraction':
        push('WatchSessionInteractions', { state: {} })
        return reply({ status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' })
      case 'SendAction':
        queue = [{ turnId: 'queued', action: params.action }]
        row = { ...row, queueRevision: 2 }
        push('WatchSessions', { updated: { session: row } })
        return reply({ turnId: 'queued', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' })
      case 'InterruptTurn': return reply({ interrupted: true })
      case 'ReadSession': return reply(checkpoints?.[params.sessionId] ?? { checkpoint: { conversationState: {} } })
      case 'GetSessionBlobs': {
        // 一轮只有一条用户输入，轮次和消息分别按原生引用取回。
        const data = { 'dA==': 'CgMKAXU=', 'dQ==': 'CgFB' }
        return reply({ blobs: params.blobIds.map(blobId => ({ blobId, data: data[blobId] })) })
      }
      default: return reply({ code: 'unimplemented', message: 'internal-error-not-for-web' })
    }
  })
  const env = { GROK_HOME: dir }
  if (!managed) {
    env.GROK_AGENT_HOST_SOCKET = socket
    server.listen(socket)
    await once(server, 'listening')
  }
  t.after(async () => {
    owner.abort()
    await ctx.fiber.dispose()
    server.close()
    for (const peer of peers) peer.destroy()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = createAcpRuntime([{ id: agentId, name: 'Grok', command: 'grok', connection: 'agent-host', env }],
    owner.signal, { spawn(options) {
      assert.ok(managed, '外部 daemon 不应启动 stdio')
      const { command, args, env } = cli.configuration
      const path = options.env.GROK_AGENT_HOST_SOCKET
      assert.equal(dirname(path), dir)
      server.listen(path)
      return new LocalSubprocessRuntime(ctx).spawn({ ...options, argv: [command, ...args], env })
    } })
  const api = acpRequests(t, runtime.routes, owner)
  if (signedIn) {
    const list = await api.json('sessions', { agentId })
    assert.equal(list.capabilities.agentHost, true)
    assert.deepEqual(list.capabilities.models[0].options.map(item => item.value), ['grok-4.7', 'grok-4.5'])
  }
  return { ...api, push, requests, cli, schedule: runtime.schedule, watches }
}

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

test('Grok 网页审批展示目标，按原生查询回答允许、拒绝和取消', { timeout: 8000 }, async t => {
  const search = { args: { searchTerm: 'test query', toolCallId: 'search' } }
  const fetch = { args: { url: 'https://example.org/page', toolCallId: 'fetch' } }
  const cases = [
    [{ webSearchRequestQuery: search }, 'allow', { webSearchRequestResponse: { approved: {} } }],
    [{ id: 1, webSearchRequestQuery: search }, 'deny', { id: 1, webSearchRequestResponse: { rejected: { decline: 1 } } }],
    [{ id: 2, webSearchRequestQuery: search }, undefined, { id: 2, webSearchRequestResponse: { rejected: { decline: 2 } } }],
    [{ id: 3, webSearchRequestQuery: { ...search, xSearch: true } }, 'allow', { id: 3, webSearchRequestResponse: { approved: {} } }],
    [{ id: 4, webFetchRequestQuery: fetch }, 'allow', { id: 4, webFetchRequestResponse: { approved: {} } }],
    [{ id: 5, webFetchRequestQuery: fetch }, undefined, { id: 5, webFetchRequestResponse: { rejected: {} } }],
  ]
  const pending = cases.map(([interactionQuery], i) => ({ interactionId: 'external:' + i, turnId: 'external', interactionQuery }))
  const { watch, action, requests, push } = await setup(t, { interactions: [pending[0]] })
  const next = await watch(id)
  for (const [index, [interactionQuery, optionId, interactionResponse]] of cases.entries()) {
    const { interactionId } = pending[index]
    if (index) push('WatchSessionInteractions', { state: { interactions: [pending[index]] } })
    const { permissions: [card] } = await next(state => state.permissions.length)
    assert.equal(card.form, undefined)
    assert.deepEqual(card.options.map(option => option.optionId), ['allow', 'deny'])
    const web = interactionQuery.webSearchRequestQuery
    assert.match(card.toolCall.title, web ? web.xSearch ? /XSearch/ : /WebSearch/ : /WebFetch/)
    assert.equal(card.toolCall.toolCallId, web ? 'search' : 'fetch')
    assert.deepEqual(card.toolCall.rawInput, web ? { query: 'test query' } : { url: fetch.args.url })
    const reply = { action: 'permission', sessionId: id, requestId: card.requestId }
    await action({ ...reply, optionId: 'unknown' }, 400)
    await action({ ...reply, optionId })
    await next(state => !state.permissions.length)
    assert.deepEqual(requests.filter(req => req.method === 'RespondToInteraction').at(-1).params,
      { sessionId: id, interactionId, interactionResponse })
  }
  assert.equal(requests.filter(req => req.method === 'RespondToInteraction').length, cases.length)
})

test('Grok 未识别的交互只提示原生处理，不接受网页代答', { timeout: 8000 }, async t => {
  const unknown = { interactionId: 'other', interactionQuery: { futureRequestQuery: {} } }
  const { watch, action, requests, push } = await setup(t, { interactions: [unknown] })
  const next = await watch(id)
  const { permissions: [card] } = await next(state => state.permissions.length)
  assert.equal(card.form.serverName, 'Grok')
  assert.equal(card.form.readOnly, true)
  assert.match(card.form.message, /原生客户端/)
  await action({ action: 'permission', sessionId: id, requestId: card.requestId, optionId: 'allow' }, 409)
  assert.equal(requests.some(req => req.method === 'RespondToInteraction'), false)
  push('WatchSessionInteractions', { state: {} })
  await next(state => !state.permissions.length)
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
