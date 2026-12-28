import assert from 'node:assert/strict'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { build } from 'esbuild'
import { AcpSession } from '../src/host/acp/session.mjs'
import { antigravityQuestions } from '../src/host/acp/antigravity-questions.mjs'
import { sessionStream } from '../src/host/acp/session-stream.mjs'
import { input, sessionId, step, terminal } from './support/acp-history.mjs'

const cwd = '/fixture/acp'
const rawId = 'same-native-id'
const displayId = 'grok:' + rawId
const workspace = { workspaceId: 'workspace', path: cwd, title: '工作区', sessionIds: [rawId] }
const info = { sessionId: rawId, cwd, title: '原生 CLI 会话', updatedAt: '2026-11-25T00:00:00Z' }
const capabilities = { loadSession: true, sessionCapabilities: { list: {} } }
const opencode = { id: 'work', name: 'OpenCode', brand: 'opencode', connection: 'opencode' }
const update = (sessionUpdate, text, replay = false) => ({
  kind: 'update', time: 1000, replay, update: { sessionUpdate, content: { type: 'text', text } },
})
const tool = (sessionUpdate, fields, replay = false) => ({
  kind: 'update', time: 1000, replay, update: { sessionUpdate, toolCallId: 'tool', ...fields },
})
const done = stopReason => ({ kind: 'done', time: 1001, stopReason })

// DSH Web 负责提供 store 模块，离线测试仅替换其快照订阅。
const storeModule = 'data:text/javascript,' + encodeURIComponent(`
  export function defineStore() { throw new Error('无 DOM 装配不需要界面存储') }
  export function notifySubscribers(listeners) { for (const notify of [...listeners]) notify() }
  export function createSnapshotStore(value) {
    const listeners = new Set();
    const set = next => { value = next; notifySubscribers(listeners) }
    return { getSnapshot: () => value, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      set, update: edit => { const next = structuredClone(value); edit(next); set(next) } }
  }
`)

async function sourceModule() {
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { createAcpAdapter } from './src/client/native-acp/adapter.js'
      export { installAcpModelPicker } from './src/client/native-acp/model-picker.js'
      export { createHarnessControllers } from './src/client/native-dsh/harness-controllers.js'
      export { Context } from '@deepseek-ai/cordis'
      export { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
      export { ConversationController } from '@deepseek-ai/dsh-client-ui-conversation/src/client/service.ts'
      export { ComposerBlockRegistry } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/blocks.ts'
      export { registerMessageConversationNode } from '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/message.ts'
      export { registerAssistantConversationNode } from '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/assistant.ts'
      export { registerTurnTailConversationNode } from '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/turn-tail.ts'
      export { registerChatConversationView } from '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
    ` },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
    plugins: [{ name: 'dsh-snapshot-store', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({ path: storeModule, external: true }))
    } }],
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text + '\n//# sourceURL=acp-assembly-test.mjs').toString('base64')}`)
}

async function fixture(t, singleSource = false, agentCapabilities = capabilities, agent = { id: 'grok', name: 'Grok' }) {
  const { createAcpAdapter, createHarnessControllers, installAcpModelPicker, Context, UiConversation, ConversationController, ComposerBlockRegistry,
    registerMessageConversationNode, registerAssistantConversationNode, registerTurnTailConversationNode,
    registerChatConversationView } = await sourceModule()
  const { createSnapshotStore } = await import(storeModule)
  const lifecycle = new AbortController()
  const root = new Context()
  t.after(async () => { lifecycle.abort(); await root.fiber.dispose() })
  const previousDocument = globalThis.document
  globalThis.document = { baseURI: 'http://localhost/web/' }
  t.after(() => { globalThis.document = previousDocument })

  let ready = Promise.withResolvers()
  const calls = []
  const watches = []
  let catalog
  let rejectNextPrompt
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input)
    const query = Object.fromEntries(url.searchParams)
    const content = options.body === undefined ? undefined : JSON.parse(options.body)
    calls.push([url.pathname, content ?? query])
    if (url.pathname === '/web/api/acp/sessions') {
      return Response.json({ sessions: [info], capabilities: agentCapabilities })
    }
    if (url.pathname === '/web/api/acp/watch') {
      if (query.catalog) return new Response(new ReadableStream({ start(controller) { catalog = controller } }),
        { headers: { 'content-type': 'text/event-stream' } })
      watches.push(options.signal)
      const body = new ReadableStream({ start: ready.resolve })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.pathname === '/web/api/acp/action') {
      if (content.action === 'new') return Response.json({ session: { sessionId: 'new-raw', cwd: content.cwd } })
      if (content.action === 'prompt' && rejectNextPrompt) {
        rejectNextPrompt(content)
        rejectNextPrompt = undefined
        throw new TypeError('网络已断开')
      }
      return Response.json({ accepted: true })
    }
    throw new Error(`意外的请求 ${url.pathname}`)
  })
  const nativeWorkspaces = { list: createSnapshotStore({
    phase: 'ready', state: 'idle', items: [workspace], archivedSessionIds: [], pinnedSessionIds: [],
  }) }
  const native = { id: 'dsh', workspaces: nativeWorkspaces, sessions: {
    list: createSnapshotStore({ phase: 'ready', ids: [rawId], projectionsBySession: {}, byId: {
      [rawId]: { id: rawId, cwd, displayTitle: 'DSH 会话', retainedBy: {} },
    } }),
    scopeOf() {}, searchResultLimit: 0,
  } }
  const source = createAcpAdapter(root, lifecycle.signal, agent, singleSource ? undefined : nativeWorkspaces, (kind, query, signal) => {
    assert.equal(kind, 'acp')
    const url = new URL('api/acp/watch', globalThis.document.baseURI)
    url.search = query.toString()
    return fetch(url, { signal })
  })
  const aggregate = singleSource ? createHarnessControllers([source], undefined, source.id,
    { workspaceOrder: createSnapshotStore([]), namespaceBase: true })
    : createHarnessControllers([native, source], undefined, native.id, { workspaceOrder: createSnapshotStore([]) })
  root.provide('sessions', aggregate.sessions)
  root.provide('workspaces', aggregate.workspaces)
  const conversation = new UiConversation(root, aggregate.sessions)
  registerMessageConversationNode(root)
  registerAssistantConversationNode(root)
  registerTurnTailConversationNode(root)
  registerChatConversationView(root)
  new ConversationController(root, { blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(undefined) })
  await source.start()
  let revision = 0
  async function emit(log, status, extra = {}, event) {
    const stream = await ready.promise
    const content = { info, status, revision: ++revision, log, permissions: [], configOptions: [], ...extra }
    stream.enqueue(new TextEncoder().encode((event ? 'event: ' + event + '\n' : '') + `data: ${JSON.stringify(content)}\n\n`))
    for (let attempt = 0; attempt < 40 && source.sessions.binding(content.info.sessionId)?.session.getSnapshot().openState === 'loading'; attempt++) {
      await pause(1)
    }
    await pause(1)
  }
  async function closeWatch() {
    const stream = await ready.promise
    ready = Promise.withResolvers()
    stream.close()
  }
  function failPrompt() {
    const failed = Promise.withResolvers()
    rejectNextPrompt = failed.resolve
    return failed.promise
  }
  const notifyDirectory = () => catalog.enqueue(new TextEncoder().encode('data: {}\n\n'))
  return { source, aggregate, nativeWorkspaces, conversation, calls, watches, emit, closeWatch, failPrompt, installAcpModelPicker,
    notifyDirectory }
}

for (const local of [true, false]) {
  test(`Antigravity Web UI 来源在${local ? '本机原位交接首发' : '远程保留 ACP 新建'}，身份始终按来源隔离`, async t => {
    const previous = globalThis.location
    globalThis.location = new URL(local ? 'http://localhost:3190/' : 'https://dsh.example/')
    t.after(() => { globalThis.location = previous })
    const { source, aggregate, calls, emit } = await fixture(t, true, { antigravity: true, sessionCapabilities: { list: {} } },
      { id: 'my-agy', name: 'My Agent', brand: 'antigravity', connection: 'web-ui' })
    const draft = await source.sessions.create({ cwd })
    const display = 'my-agy:' + draft
    assert.equal(aggregate.sessions.list.getSnapshot().byId[display].blank, true)
    if (!local) {
      assert.equal(draft, 'new-raw')
      assert.equal(calls.at(-1)[1].action, 'new')
      assert.equal(source.web, false)
      return
    }
    assert.match(draft, /^web-new-/)
    const ref = aggregate.sessions.retain(display, { source: 'mainView' })
    await ref.ready
    assert.equal(ref.binding.session.getSnapshot().openState, 'open')
    assert.equal((await ref.binding.session.prompt([{ type: 'text', text: '网页首发不走 ACP' }])).ok, false)
    assert.deepEqual(calls, [['/web/api/acp/sessions', { agentId: 'my-agy', web: '1' }]])
    let next
    source.web.adopt(draft, { ...info, sessionId: 'first', running: true }, id => {
      next = aggregate.sessions.list.getSnapshot().byId['my-agy:' + id]
      assert.ok(aggregate.sessions.list.getSnapshot().byId[display])
    })
    ref.release()
    assert.equal(next.running, true)
    assert.equal(next.cwd, cwd)
    assert.equal(aggregate.sessions.list.getSnapshot().byId[display], undefined)
    source.web.changed([{ cascadeId: 'unknown', summary: { waitingSteps: [1] } },
      { cascadeId: 'first', summary: { waitingSteps: [1] } }])
    const { byId } = aggregate.sessions.list.getSnapshot()
    assert.equal(byId['my-agy:unknown'], undefined)
    assert.equal(byId['my-agy:first'].webWaiting, 'approval')
    assert.ok(source.workspaces.list.getSnapshot().items.find(row => row.path === cwd)?.registered)
    const first = aggregate.sessions.retain('my-agy:first', { source: 'mainView' })
    t.after(() => first.release())
    const questions = [{ question: '选择分支', options: ['A', 'B'] }]
    const question = { ...tool('tool_call', { title: 'ask_question', status: 'pending', rawInput: { questions } }),
      questions: antigravityQuestions({ questions }), replay: true }
    const state = { info: { ...info, sessionId: 'first' }, capabilities: { antigravity: true } }
    await emit([update('user_message_chunk', '开始', true), question], 'running', state)
    await first.ready
    assert.equal(first.binding.session.getSnapshot().openState, 'open')
    assert.equal(aggregate.sessions.list.getSnapshot().byId['my-agy:first'].webWaiting, 'question')
    await emit([update('user_message_chunk', '开始', true), question, done('cancelled')], 'idle', state)
    assert.equal(aggregate.sessions.list.getSnapshot().byId['my-agy:first'].webWaiting, undefined)
  })
}

test('未打开官方页面的聚合侧栏从 Hub 目录恢复等待，处理后同一轮回到运行中', async t => {
  const previous = globalThis.location
  globalThis.location = new URL('http://localhost:3190/')
  t.after(() => { globalThis.location = previous })
  const { source, aggregate } = await fixture(t, false, { antigravity: true, sessionCapabilities: { list: {} } },
    { id: 'my-agy', name: 'My Agent', brand: 'antigravity', connection: 'web-ui' })
  const row = { ...info, running: true, hubActive: true, webWaiting: 'approval' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sessions: [row] }))
  const current = () => aggregate.sessions.list.getSnapshot().byId['my-agy:' + rawId]
  const refresh = source.sessions.refresh()
  // 目录请求在途时旧页面还可能发来变更。后台交互仍应随这次清单切换到正确类型。
  source.web.changed([{ cascadeId: rawId, summary: { waitingSteps: [1] } }])
  await refresh
  assert.equal(current().webWaiting, 'approval')
  assert.equal(current().running, true)
  assert.equal(current().hubActive, true)
  source.web.changed([{ cascadeId: rawId, summary: {} }])
  assert.equal(current().webWaiting, 'approval')
  row.webWaiting = 'question'
  await source.sessions.refresh()
  assert.equal(current().webWaiting, 'question')
  delete row.webWaiting
  await source.sessions.refresh()
  assert.equal(current().webWaiting, undefined)
  assert.equal(current().running, true)
})

test('自定义 ACP 来源在握手宣告额度后才请求，普通刷新不重复读，撤销能力后清空', async t => {
  const { source } = await fixture(t)
  const { accountQuota, capabilities } = source
  const windows = [{ key: 'plan:week', minutes: 10080, remaining: 60 }]
  let reads = 0
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.pathname, '/web/api/acp/quota')
    assert.equal(url.searchParams.get('agentId'), source.id)
    ++reads
    return Response.json({ windows, retryAt: Date.now() + 60_000 })
  })
  const stop = accountQuota.watch()
  t.after(stop)
  assert.equal(reads, 0)
  capabilities.set({ quota: true })
  await accountQuota.refresh()
  assert.deepEqual(accountQuota.store.getSnapshot().windows, windows)
  capabilities.set({ quota: true, loadSession: true })
  assert.equal(reads, 1)
  capabilities.set({})
  assert.equal(accountQuota.store.getSnapshot(), null)
  await accountQuota.refresh()
  assert.equal(reads, 1)
})

test('OpenCode 共享服务的目录通知刷新原生会话，浏览目录不会打开会话或轮询其他品牌额度', { timeout: 5000 }, async t => {
  const previous = globalThis.window
  globalThis.window = new EventTarget()
  t.after(() => { globalThis.window = previous })
  const caps = { ...capabilities, opencode: true }
  const { source, aggregate, calls, notifyDirectory } = await fixture(t, false, caps, opencode)
  const release = source.accountQuota.watch()
  t.after(release)
  await source.accountQuota.refresh()
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/watch')), [
    ['/web/api/acp/watch', { agentId: 'work', catalog: '1' }],
  ])
  assert.equal(calls.some(([url]) => url.endsWith('/quota')), false)
  const updated = Promise.withResolvers()
  const row = { ...info, sessionId: 'ses_new', title: '终端新建', running: true }
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.pathname, '/web/api/acp/sessions')
    return Response.json({ sessions: [row], capabilities: caps })
  })
  t.after(aggregate.sessions.list.subscribe(() => {
    const next = aggregate.sessions.list.getSnapshot()
    if (next.byId['work:ses_new']) updated.resolve(next)
  }))
  notifyDirectory()
  const list = await updated.promise
  assert.equal(list.byId['work:ses_new'].displayTitle, row.title)
  assert.equal(list.byId['work:ses_new'].running, true)
  assert.equal(list.byId['work:' + rawId], undefined)
  assert.equal(list.byId[rawId].displayTitle, 'DSH 会话')
})

test('OpenCode 独立页为分叉来源添加当前来源的展示前缀，不把普通分支当作子会话', async t => {
  const caps = { ...capabilities, opencode: true }
  const { aggregate, emit } = await fixture(t, true, caps, opencode)
  const ref = aggregate.sessions.retain('work:' + rawId, { source: 'mainView' })
  t.after(() => ref.release())
  await emit([], 'idle', { capabilities: caps, forkedFromId: 'ses_source' })
  const { session } = await ref.ready
  assert.equal(session.getSnapshot().forkedFromId, 'work:ses_source')
  assert.equal(session.getSnapshot().subagent, null)
  await emit([], 'idle', { capabilities: caps })
  assert.equal(session.getSnapshot().forkedFromId, undefined)
})

test('OpenCode 查看仅确认当前已加载的 idle，另一端回执不影响手动未读和下一轮', async t => {
  const caps = { ...capabilities, opencode: true }
  const { source: { sessions }, aggregate, emit, calls } = await fixture(t, true, caps, opencode)
  const ref = aggregate.sessions.retain('work:' + rawId, { source: 'mainView' })
  t.after(() => ref.release())
  const idle = Date.parse(info.updatedAt)
  const row = { ...info, idle, readThrough: idle - 500 }
  const prompt = update('user_message', '查看状态', true)
  await emit([prompt, done('end_turn')], 'idle', { info: row, capabilities: caps })
  await ref.ready
  sessions.mark(rawId, false)
  sessions.mark(rawId, false)
  const reads = () => calls.filter(([, body]) => body.action === 'unread').map(([, body]) => body)
  assert.deepEqual(reads(), [{ action: 'unread', agentId: 'work', sessionId: rawId, cwd, value: false, idle }])
  await emit([prompt, done('end_turn')], 'idle', { info: { ...row, title: '改名', updatedAt: new Date(idle + 50).toISOString() }, capabilities: caps })
  assert.deepEqual(sessions.unreadIds(), [])
  const next = { ...row, idle: idle + 100, updatedAt: new Date(idle + 100).toISOString() }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.body) calls.push([url.pathname, JSON.parse(options.body)])
    return Response.json({ sessions: [next], capabilities: caps })
  })
  await sessions.refresh()
  sessions.mark(rawId, false)
  assert.deepEqual(sessions.unreadIds(), [rawId])
  assert.equal(reads().length, 1)
  next.readThrough = next.idle
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [])
  sessions.mark(rawId, true)
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  assert.equal(reads().length, 1)
  const cached = aggregate.sessions.retain('work:' + rawId, { source: 'recentViews' })
  t.after(() => cached.release())
  ref.release()
  next.idle++
  await sessions.refresh()
  sessions.mark(rawId, false)
  assert.deepEqual(sessions.unreadIds(), [])
  assert.equal(reads().at(-1).idle, next.idle)
})

test('OpenCode 会话以原生 inbox 标识撤回和转插话，保留模型、变体和 Agent 的实际选项', async t => {
  const caps = { ...capabilities, opencode: true }
  const { aggregate, calls, emit } = await fixture(t, false, caps, opencode)
  const ref = aggregate.sessions.retain('work:' + rawId, { source: 'mainView' })
  t.after(() => ref.release())
  const configOptions = [['model', 'model', 'vendor/model'], ['variant', 'thought_level', 'high'], ['mode', 'mode', 'build']]
    .map(([id, category, value]) => ({ id, type: 'select', category, currentValue: value, options: [{ value, name: value }] }))
  const queued = { itemId: 'inq_one', requestId: 'client-id', content: [{ type: 'text', text: '补充' }] }
  await emit([], 'running', { capabilities: caps, queue: [queued], configOptions })
  const { session } = await ref.ready
  assert.equal(session.workingDirectory(), cwd)
  assert.equal(session.executionWorkingDirectory(), cwd)
  assert.deepEqual(session.acpConfigOptions.getSnapshot(), configOptions)
  const [row] = session.projections.faceOf('inbox').getSnapshot()['next-turn']
  assert.equal(row.id, queued.itemId)
  assert.equal(row.source.rpcId, queued.requestId)
  for (const kind of ['edit', 'move']) assert.equal((await session.updateQueue(row.id, { kind })).ok, false)
  for (const kind of ['steer', 'remove']) assert.equal((await session.updateQueue(row.id, { kind })).ok, true)
  assert.deepEqual(calls.filter(([, input]) => input.action === 'queue').map(([, input]) => input),
    ['steer', 'remove'].map(kind => ({ agentId: 'work', sessionId: rawId, cwd, action: 'queue', itemId: row.id, change: { kind } })))
  const steer = { ...queued, delivery: 'steer' }
  await emit([], 'running', { capabilities: caps, queue: [steer] })
  assert.deepEqual(session.projections.faceOf('inbox').getSnapshot()['next-step'], [row])
  assert.deepEqual(session.projections.faceOf('inbox').getSnapshot()['next-turn'], [])
  assert.equal((await session.updateQueue(null, { kind: 'resume' })).ok, false)
  await emit([], 'idle', { capabilities: caps, queue: [steer], queuePaused: true })
  assert.deepEqual(session.projections.faceOf('inbox').getSnapshot()['next-turn'], [row])
  assert.equal((await session.prompt([{ type: 'text', text: '追加' }], 'queue')).ok, true)
  assert.equal(session.getSnapshot().running, false)
  assert.equal((await session.resumeQueue()).ok, true)
  assert.deepEqual(calls.at(-1)[1], { agentId: 'work', sessionId: rawId, cwd, action: 'queue', itemId: row.id, change: { kind: 'resume' } })
})

test('独立 agy 的查看回执只清除对应活动的自动未读，手动未读和后续回复不受影响', async t => {
  const caps = { antigravity: true, sessionCapabilities: { list: {} } }
  const { source: { sessions } } = await fixture(t, false, caps,
    { id: 'my-agy', name: 'Antigravity', brand: 'antigravity', connection: 'web-ui' })
  const row = { ...info }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sessions: [row], capabilities: caps }))
  sessions.mark(rawId, false)
  const time = Date.parse(info.updatedAt) + 1000
  row.updatedAt = new Date(time).toISOString()
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  row.readThrough = time
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [])
  row.updatedAt = new Date(time + 1).toISOString()
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  sessions.mark(rawId, true)
  row.readThrough = time + 1
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  assert.equal(sessions.receipts.getSnapshot()[rawId], null)
})

test('Grok 初始化晚于已读回执时核对输入索引，手动未读和后续真实输入仍生效', async t => {
  const { source: { sessions } } = await fixture(t)
  const row = { sessionId: rawId, cwd, updatedAt: '2026-11-25T00:00:00.032Z' }
  const receipt = { [rawId]: Date.parse(info.updatedAt) }
  sessions.receipts.set(receipt)
  let checks = 0
  let hasPrompts = false
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (!body) return Response.json({ sessions: [row], capabilities: { ...capabilities, grok: true } })
    assert.equal(JSON.parse(body).action, 'hasPrompts')
    checks++
    if (hasPrompts === undefined) throw new TypeError('索引查询失败')
    return Response.json({ hasPrompts })
  })
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [])
  assert.strictEqual(sessions.receipts.getSnapshot(), receipt)
  await sessions.refresh()
  assert.equal(checks, 1)
  sessions.mark(rawId, true)
  assert.deepEqual(sessions.unreadIds(), [rawId])
  sessions.mark(rawId, false)
  hasPrompts = true
  row.updatedAt = '2026-11-25T00:00:00.033Z'
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  assert.equal(checks, 2)
  row.updatedAt = '2026-11-25T00:00:01Z'
  hasPrompts = undefined
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [rawId])
  assert.equal(checks, 3)
})

test('Grok 输入索引未返回时目录仍可用，迟到的空记录不覆盖新消息', async t => {
  const { source: { sessions }, emit } = await fixture(t)
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const row = { ...info, title: '新标题', updatedAt: '2026-11-25T00:00:01Z' }
  sessions.receipts.set({ [rawId]: Date.parse(info.updatedAt) })
  const reference = sessions.retain(rawId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (!body) return Response.json({ sessions: [row], capabilities: { ...capabilities, grok: true } })
    started.resolve()
    return pending.promise
  })
  const refreshing = sessions.refresh()
  await started.promise
  assert.equal(sessions.list.getSnapshot().byId[rawId].title, row.title)
  assert.deepEqual(sessions.unreadIds(), [])
  await emit([update('user_message_chunk', '新问题'), update('agent_message_chunk', '新回答'), done('end_turn')],
    'idle', { info: { ...row, updatedAt: '2026-11-25T00:00:02Z' } })
  pending.resolve(Response.json({ hasPrompts: false }))
  await refreshing
  assert.deepEqual(sessions.unreadIds(), [rawId])
})

test('原生 Grok 目录草稿复用原 ID，另一端已投递时即使正文未到也不能再复用', async t => {
  const { source: { sessions }, emit, calls } = await fixture(t, true, { ...capabilities, agentHost: true })
  const draft = { ...info, blank: true }
  const request = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => url.pathname.endsWith('/sessions')
    ? Response.json({ sessions: [draft], capabilities: { ...capabilities, agentHost: true } })
    : request(url, options))
  await sessions.refresh()
  const opened = await sessions.create({ cwd })
  assert.equal(opened, rawId)
  assert.ok(!calls.some(([, body]) => body.action === 'new'))
  const reference = sessions.retain(opened, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle', { info: { ...draft, blank: false, firstPromptId: 'other' } })
  assert.equal((await reference.ready).session.getSnapshot().blank, false)
  assert.notEqual(await sessions.create({ cwd }), rawId)
})

test('ACP 空草稿刷新时间不产生自动未读或旧回执', async t => {
  const { source: { sessions } } = await fixture(t)
  const id = await sessions.create({ cwd })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sessions: [
    { sessionId: id, cwd, blank: true, updatedAt: info.updatedAt },
  ], capabilities }))
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [])
  assert.equal(Object.hasOwn(sessions.receipts.getSnapshot(), id), false)
  sessions.receipts.set({ [id]: 0 })
  assert.deepEqual(sessions.unreadIds(), [])
})

test('独立 ACP 页面登记工作目录并路由到唯一 Agent，展示身份仍隔离原生 DSH ID', async t => {
  const { aggregate, calls } = await fixture(t, true)
  assert.deepEqual(aggregate.sessions.list.getSnapshot().ids, [`grok:${rawId}`])
  const path = `${cwd}/independent-workspace`
  const created = Date.now()
  const clock = t.mock.method(Date, 'now', () => created)
  const workspace = await aggregate.workspaces.create({ path })
  assert.equal(workspace.path, path)
  assert.equal(Date.parse(workspace.createdAt), created)
  clock.mock.mockImplementation(() => created + 5000)
  assert.equal((await aggregate.workspaces.create({ path })).createdAt, workspace.createdAt)
  assert.notEqual(workspace.workspaceId, path)
  const newId = await aggregate.sessions.create({ workspaceId: workspace.workspaceId })
  assert.equal(newId, 'grok:new-raw')
  assert.deepEqual(calls.find(([, value]) => value?.action === 'new'), [
    '/web/api/acp/action', { agentId: 'grok', action: 'new', cwd: path },
  ])
})

test('跨来源 ACP 草稿在首条消息被接收后才登记到目标 Agent，删除会话仍保留目录', async t => {
  const { aggregate, source, nativeWorkspaces, emit } = await fixture(t)
  const id = await aggregate.sessions.create({ workspaceId: workspace.workspaceId, agentPreset: 'harness:grok' })
  const registered = () => source.workspaces.list.getSnapshot().items.find(row => row.path === cwd).registered
  const reference = aggregate.sessions.retain(id, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle', { info: { sessionId: 'new-raw', cwd, blank: true } })
  const { session } = await reference.ready
  assert.equal(registered(), false)
  const content = [{ type: 'text', text: '发给 Agent' }]
  assert.equal((await session.prompt(content, 'queue', AbortSignal.abort())).ok, false)
  assert.equal(registered(), false)
  assert.equal((await session.prompt(content, 'queue', undefined, 'sent')).ok, true)
  assert.equal(registered(), false)
  await emit([], 'running', { info: { sessionId: 'new-raw', cwd, blank: false, firstPromptId: 'sent' } })
  assert.equal(registered(), true)
  assert.deepEqual(nativeWorkspaces.list.getSnapshot().items, [workspace])
  await source.sessions.deleteSession('new-raw')
  assert.equal(registered(), true)
})

test('ACP 的迟到回执只为本次真正发送的草稿登记目录', async t => {
  const { aggregate, source, emit, failPrompt } = await fixture(t)
  const id = await aggregate.sessions.create({ workspaceId: workspace.workspaceId, agentPreset: 'harness:grok' })
  const reference = aggregate.sessions.retain(id, { source: 'mainView' })
  t.after(() => reference.release())
  const info = { sessionId: 'new-raw', cwd, blank: true }
  await emit([], 'idle', { info })
  const { session } = await reference.ready
  const submitted = failPrompt()
  const result = await session.prompt([{ type: 'text', text: '已发出但回执断开' }], 'queue')
  assert.equal(result.ok, false)
  const { requestId } = await submitted
  assert.equal(source.workspaces.list.getSnapshot().items[0].registered, false)
  await emit([], 'idle', { info: { ...info, blank: false, firstPromptId: requestId }, acceptedRequestIds: [requestId] })
  assert.equal(source.workspaces.list.getSnapshot().items[0].registered, true)
})

test('同一 ACP 空会话由别处首发时不认领另一提交的工作区', async t => {
  const { aggregate, source, emit } = await fixture(t)
  const id = await aggregate.sessions.create({ workspaceId: workspace.workspaceId, agentPreset: 'harness:grok' })
  const reference = aggregate.sessions.retain(id, { source: 'mainView' })
  t.after(() => reference.release())
  const info = { sessionId: 'new-raw', cwd, blank: true }
  await emit([], 'idle', { info })
  const { session } = await reference.ready
  await session.prompt([{ type: 'text', text: '被拒绝' }], 'queue', undefined, 'declined')
  await emit([{ kind: 'prompt', requestId: 'declined', content: [], time: 10 },
    { kind: 'done', rejected: true, time: 20 }], 'idle', { info })
  assert.equal(source.workspaces.list.getSnapshot().items[0].registered, false)
  await emit([], 'idle', { info: { ...info, blank: false, firstPromptId: 'other-page' } })
  assert.equal(source.workspaces.list.getSnapshot().items[0].registered, false)
})

test('ACP 会话经 DSH 普通输入发送，实时记录与旧 CLI 历史共用原生对话视图', async t => {
  const { aggregate, conversation, calls, emit } = await fixture(t)
  const row = () => aggregate.sessions.list.getSnapshot().byId[displayId]
  assert.deepEqual(aggregate.sessions.list.getSnapshot().ids, [rawId, displayId])
  assert.equal(row().displayTitle, info.title)
  assert.deepEqual(aggregate.workspaces.list.getSnapshot().items[0].sessionIds, [rawId, displayId])
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView', facets: { conversation: true } })
  t.after(() => reference.release())
  const previous = [
    update('user_message_chunk', 'CLI ', true), update('user_message_chunk', '问题', true),
    update('agent_message_chunk', '旧回复', true),
  ]
  await emit(previous, 'idle')
  const { ctx, session, eventSource } = await reference.ready
  assert.equal(aggregate.sessions.scopeOf(ctx), displayId)
  assert.equal(session.sessionId, displayId)
  const chat = conversation.binding(displayId)
  chat.activate('chat')
  const text = () => {
    const view = chat.target('chat').getSnapshot()
    return view.order.flatMap(key => {
      const { content, blocks } = view.nodes.get(key).data
      return (content ?? blocks ?? []).map(block => block.text).filter(Boolean)
    })
  }
  assert.deepEqual(text(), ['CLI 问题', '旧回复'])
  assert.deepEqual(await ctx.conversation.sendSession(session, '网页续聊', [], 'queue'), { kind: 'success' })
  const prompt = calls.find(([, body]) => body.action === 'prompt')[1]
  assert.equal(prompt.sessionId, rawId)
  assert.equal(prompt.cwd, cwd)
  assert.deepEqual(prompt.content, [{ type: 'text', text: '网页续聊' }])
  const submitted = { kind: 'prompt', time: 1002, requestId: prompt.requestId, content: prompt.content }
  await emit([...previous, submitted, update('user_message_chunk', '网页续聊'), update('agent_message_chunk', '新'),
    tool('tool_call', { title: '跑检查', status: 'in_progress', rawInput: { name: 'fixture' } })], 'running')
  assert.ok(text().includes('新'))
  assert.equal(text().filter(value => value === '网页续聊').length, 1)
  assert.equal(session.getSnapshot().pendingSubmissions.length, 0)
  assert.equal(session.getSnapshot().running, true)
  assert.equal(eventSource.getSnapshot().entries.filter(({ event }) => event.type === 'tool/call').length, 1)
  const updatedAt = '2026-11-26T00:00:00Z'
  await emit([...previous, submitted, update('agent_message_chunk', '新'),
    tool('tool_call', { title: '跑检查', status: 'in_progress' }),
    tool('tool_call_update', { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '通过' } }] }),
    update('agent_message_chunk', '结果'), done('end_turn')], 'idle', { info: { ...info, updatedAt } })
  assert.equal(eventSource.getSnapshot().entries
    .find(({ event }) => event.type === 'tool/result').event.data.message.content[0].text, '通过')
  assert.equal(session.getSnapshot().running, false)
  assert.ok(text().includes('结果'))
  assert.equal(row().updatedAt, Date.parse(updatedAt))
  assert.equal(calls.filter(([path]) => path.endsWith('/sessions')).length, 1)
  await aggregate.sessions.refresh()
  assert.equal(row().updatedAt, Date.parse(updatedAt))
})

test('ACP 编辑重发从提交到原生消息接手持续显示气泡，失败时撤销', async t => {
  const caps = { ...capabilities, grok: true }
  const { aggregate, emit, conversation, calls } = await fixture(t, false, caps)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView', facets: { conversation: true } })
  t.after(() => reference.release())
  const original = update('user_message_chunk', '旧消息', true)
  original.update._meta = { promptIndex: 0 }
  await emit([original, done('end_turn')], 'idle', { capabilities: caps })
  const { session } = await reference.ready
  const chat = conversation.binding(displayId)
  chat.activate('chat')
  const view = () => chat.target('chat').getSnapshot()
  const user = () => view().order.map(key => view().nodes.get(key)).find(node => node.kind === 'user')
  const edit = user()
  const target = session.editableInput(1, edit.data.seq).beforeTurnId
  const text = '编辑后的消息'
  const pending = () => session.getSnapshot().pendingSubmissions
  const first = session.beginSubmission({ edit, text })
  assert.equal(pending()[0]?.text, text)
  first.abandon()
  assert.deepEqual(pending(), [])
  const { requestId } = session.beginSubmission({ edit, text })
  assert.notEqual(requestId, first.requestId)
  await session.rewindHistory(target, text, requestId)
  assert.equal(calls.find(([, body]) => body.action === 'rewind')[1].requestId, requestId)
  await emit([], 'idle', { capabilities: caps })
  assert.equal(user(), undefined)
  assert.equal(pending()[0].editKey, edit.key)
  await emit([{ kind: 'prompt', time: 1002, requestId, content: [{ type: 'text', text }] }], 'running', { capabilities: caps })
  assert.equal(user().data.source.rpcId, requestId)
  assert.deepEqual(pending(), [])
})

for (const single of [true, false]) {
  test(`agy ${single ? '独立' : '聚合'}目录为编队和原生子智能体提供同一组只读地址，子级不进入工作区`, async t => {
    const caps = { ...capabilities, antigravity: true }
    const { aggregate, source, emit, calls } = await fixture(t, single, caps)
    const { sessions } = aggregate
    const listed = [info, { sessionId: 'first', cwd, parentId: rawId, title: 'helper', running: true },
      { sessionId: 'second', cwd, parentId: rawId, title: 'envoy', running: false },
      { sessionId: 'nested', cwd, parentId: 'first', title: 'test', running: false }]
    const fetch = globalThis.fetch
    t.mock.method(globalThis, 'fetch', (url, options) => url.pathname.endsWith('/sessions')
      ? Response.json({ sessions: listed, capabilities: caps }) : fetch(url, options))
    await sessions.refresh()
    const snapshot = () => sessions.list.getSnapshot()
    const children = id => snapshot().projectionsBySession[id]?.values.subagentCatalog
    assert.deepEqual(source.sessions.list.getSnapshot().ids, [rawId])
    assert.deepEqual(source.workspaces.list.getSnapshot().items[0].sessionIds, [rawId])
    assert.deepEqual(children(displayId).map(row => row.id), ['grok:first', 'grok:second'])
    assert.deepEqual(children('grok:first').map(row => row.id), ['grok:nested'])
    assert.equal(snapshot().byId['grok:first'].origin, 'subagent')
    assert.equal(snapshot().byId['grok:first'].parentId, displayId)
    assert.equal(snapshot().byId['grok:first'].running, true)
    const main = sessions.retain(displayId, { source: 'mainView' })
    await emit([], 'idle', { capabilities: caps, agyToolLabels: { jobs: { first: 'Gemini Architect', second: 'Local Grok Envoy' } } })
    await main.ready
    main.release()
    listed[1].running = false
    await sessions.refresh()
    assert.equal(snapshot().byId['grok:first'].running, false)
    assert.equal(snapshot().byId['grok:first'].title, 'Gemini Architect')
    assert.deepEqual(children(displayId).map(row => row.label), ['Gemini Architect', 'Local Grok Envoy'])
    assert.deepEqual(source.sessions.unreadIds(), [])
    const address = sessions.subagentAddress('grok:first')
    assert.deepEqual(address, { parentSessionId: displayId, childSessionId: 'grok:first', mode: 'one-shot' })
    assert.throws(() => sessions.retain({ ...address, parentSessionId: 'grok:second' }, { source: 'mainView' }))
    const child = sessions.retain(address, { source: 'mainView' })
    const session = child.binding.session
    assert.deepEqual(session.getSnapshot().subagent.address, address)
    assert.equal(session.getSnapshot().canAcceptDirectInput, false)
    assert.equal((await session.prompt([{ type: 'text', text: 'denied' }])).ok, false)
    assert.ok(!calls.some(([, body]) => body.action === 'prompt'))
    child.release()
    listed.splice(1)
    await sessions.refresh()
    assert.equal(snapshot().byId['grok:first'], undefined)
    assert.equal(sessions.subagentAddress('grok:first'), undefined)
    assert.equal(children(displayId)?.length ?? 0, 0)
  })
}

for (const summaryOnly of [false, true]) {
  test(`agy 终端切走后${summaryOnly ? '只更新空闲摘要' : '写入最终回复'}，侧栏结束运行并提示未读`, { timeout: 5000 }, async t => {
    const f = await terminal(t)
    const caps = await f.transport.ready
    const { source, aggregate } = await fixture(t, summaryOnly, caps)
    using db = new DatabaseSync(join(f.transport.antigravityHome, 'conversation_summaries.db'))
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER, status TEXT)')
    await writeFile(f.file, input(0, '开始'))
    const streams = []
    t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
      if (url.pathname.endsWith('/sessions')) return Response.json({ sessions: [f.record.info], capabilities: caps })
      assert.equal(url.pathname, '/web/api/acp/watch')
      streams.push(signal)
      await f.history.watch(f.record, signal)
      return sessionStream(f.record, signal, () => {}, true)
    })
    await source.sessions.refresh()
    const { sessions } = aggregate
    const id = source.id + ':' + sessionId
    const row = () => sessions.list.getSnapshot().byId[id]
    const view = sessions.retain(id, { source: 'mainView' })
    await view.ready
    assert.equal(row().running, true)
    source.sessions.mark(sessionId, false)
    // DSH 先保留最近视图，再释放主视图。目录本身不提供终端运行状态。
    const recent = sessions.retain(id, { source: 'recentViews' })
    view.release()
    await source.sessions.refresh()
    assert.equal(row().running, true)
    assert.deepEqual(source.sessions.unreadIds(), [])
    assert.equal(streams[0].aborted, false)
    const stopped = Promise.withResolvers()
    streams[0].addEventListener('abort', stopped.resolve, { once: true })
    if (summaryOnly) db.prepare('INSERT INTO conversation_summaries VALUES (?, 1, ?)').run(sessionId, 'CASCADE_RUN_STATUS_IDLE')
    else await appendFile(f.file, step(1, 'PLANNER_RESPONSE', '完成'))
    await stopped.promise
    assert.equal(row().running, false)
    assert.deepEqual(source.sessions.unreadIds(), [sessionId])
    assert.equal(streams.length, 1)
    assert.deepEqual(f.calls, [])
    source.sessions.mark(sessionId, false)
    assert.deepEqual(source.sessions.unreadIds(), [])
    recent.release()
    assert.equal(sessions.binding(id), undefined)
  })
}

for (const attached of [true, false]) {
  test(`agy ${attached ? 'ACP' : '终端'}定时等待期间会话和侧栏空闲，切走后继续跟随唤醒和结束`, async t => {
    const caps = { ...capabilities, antigravity: true }
    const { source, aggregate, emit, watches } = await fixture(t, !attached, caps)
    const { sessions } = aggregate
    const view = sessions.retain(displayId, { source: 'mainView' })
    const row = () => sessions.list.getSnapshot().byId[displayId]
    const log = [update('user_message_chunk', '工作', true), update('agent_message_chunk', '已登记')]
    const task = { kind: 'task', id: 'timer', command: 'schedule 30s', canStop: false, scheduled: true }
    const active = { capabilities: caps, acpManagement: { attached, tasks: [task] } }
    const waiting = { ...active, agyProgress: { kind: 'scheduled' } }
    await emit(log, 'running', waiting)
    const { session, eventSource } = await view.ready
    const last = () => eventSource.getSnapshot().entries.at(-1).event.type
    assert.equal(session.getSnapshot().running, false)
    assert.equal(row().running, false)
    assert.equal(session.getSnapshot().acpManagement.tasks[0].id, 'timer')
    assert.equal(last(), 'turn/end')
    const recent = sessions.retain(displayId, { source: 'recentViews' })
    view.release()
    assert.equal(watches[0].aborted, false)
    await emit([], 'running', { ...active, baseRevision: 1, from: 2, removed: ['agyProgress'] }, 'delta')
    assert.equal(session.getSnapshot().running, true)
    assert.equal(row().running, true)
    assert.notEqual(last(), 'turn/end')
    await emit([update('agent_message_chunk', '已复查')], 'running', { ...waiting, baseRevision: 2, from: 2 }, 'delta')
    assert.equal(row().running, false)
    assert.equal(watches[0].aborted, false)
    await emit([...log, done('end_turn')], 'idle', { capabilities: caps, acpManagement: { attached, tasks: [] } })
    assert.equal(row().running, false)
    assert.equal(watches[0].aborted, true)
    recent.release()
  })
}

test('agy 终端在后台重连时不提前结算，切回共用订阅，最后一个视图退出即释放', async t => {
  const caps = { ...capabilities, antigravity: true }
  const { source: { sessions }, emit, watches } = await fixture(t, true, caps)
  const terminal = { capabilities: caps, acpManagement: { attached: false, tasks: [] } }
  const log = [update('user_message_chunk', '工作', true)]
  const view = sessions.retain(rawId, { source: 'mainView' })
  await emit(log, 'running', terminal)
  const recent = sessions.retain(rawId, { source: 'recentViews' })
  view.release()
  for (const status of ['unavailable', 'opening', 'running']) {
    await emit(log, status, terminal)
    assert.equal(sessions.list.getSnapshot().byId[rawId].running, true)
    assert.deepEqual(sessions.unreadIds(), [])
  }
  const reopened = sessions.retain(rawId, { source: 'mainView' })
  recent.release()
  await emit([...log, update('agent_message_chunk', '完成', true)], 'idle', terminal)
  assert.equal(sessions.list.getSnapshot().byId[rawId].running, false)
  assert.equal(watches.length, 1)
  assert.equal(watches[0].aborted, false)
  await emit(log, 'running', terminal)
  const last = sessions.retain(rawId, { source: 'recentViews' })
  reopened.release()
  last.release()
  assert.equal(watches[0].aborted, true)
  assert.equal(sessions.binding(rawId), undefined)
})

test('运行中的文字分片不反复刷新聚合目录，改名和结束即时公布最新活动', async t => {
  const { aggregate, emit } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  const activity = (index, title = info.title) => ({ ...info, title, additionalDirectories: ['/extra'],
    updatedAt: new Date(Date.parse(info.updatedAt) + index).toISOString() })
  await emit([{ kind: 'prompt', requestId: 'r', time: 1000, content: [{ type: 'text', text: 'current' }] }],
    'running', { info: activity(0) })
  const { eventSource } = await reference.ready
  const { sessions, workspaces } = aggregate
  const before = sessions.list.getSnapshot()
  const groups = workspaces.list.getSnapshot()
  for (let i = 1; i <= 8; i++) {
    await emit([update('agent_message_chunk', 'x')], 'running', { from: i, baseRevision: i, info: activity(i) }, 'delta')
  }
  const text = eventSource.getSnapshot().entries.findLast(row => row.event.type === 'assistant/message')
  assert.equal(text.event.data.message.content[0].text, 'xxxxxxxx')
  assert.equal(sessions.list.getSnapshot() === before, true)
  assert.equal(workspaces.list.getSnapshot() === groups, true)
  await emit([], 'running', { from: 9, baseRevision: 9, info: activity(9, '改名') }, 'delta')
  const row = () => sessions.list.getSnapshot().byId[displayId]
  assert.equal(row().title, '改名')
  const last = activity(10, '改名')
  await emit([done('end_turn')], 'idle', { from: 9, baseRevision: 10, info: last }, 'delta')
  assert.equal(row().running, false)
  assert.equal(row().updatedAt, Date.parse(last.updatedAt))
})

test('增量追加保留已完成轮次的事件身份，同一轮分片与整体替换的结果一致', async t => {
  const { aggregate, emit } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  const earlier = [update('user_message_chunk', 'prior', true), update('agent_message_chunk', 'old', true), done('end_turn')]
  const recent = [{ kind: 'prompt', requestId: 'r', time: 1002, content: [{ type: 'text', text: 'current' }] },
    update('agent_message_chunk', 'next')]
  await emit([...earlier, ...recent], 'running')
  const { eventSource } = await reference.ready
  const entries = () => eventSource.getSnapshot().entries
  const first = entries()[0]
  const tail = [update('agent_message_chunk', ' chunk'), done('end_turn')]
  await emit(tail, 'idle', { from: 5, baseRevision: 1 }, 'delta')
  const merged = entries()
  assert.equal(merged.at(-1).event.type, 'turn/end')
  assert.equal(merged.findLast(row => row.event.type === 'assistant/message').event.data.message.content[0].text, 'next chunk')
  assert.strictEqual(first, merged[0])
  await emit([...earlier, ...recent, ...tail], 'idle')
  assert.deepEqual(entries(), merged)
  await emit(earlier, 'idle')
  assert.equal(entries().filter(row => row.event.type === 'turn/start').length, 1)
})

test('agy 按会话能力和工具名展示命令，退出码增量与 ACP 回放一致，其他来源保留标题', async t => {
  const caps = { ...capabilities, antigravity: true }
  const { aggregate, emit } = await fixture(t, false, caps)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  const start = [update('user_message_chunk', 'test'), tool('tool_call', {
    name: 'run_command', title: 'pwd', kind: 'execute', rawInput: { CommandLine: 'pwd' }, status: 'in_progress',
  })]
  await emit(start, 'running', { capabilities: caps })
  const { eventSource } = await reference.ready
  const events = () => eventSource.getSnapshot().entries.map(row => row.event).filter(e => e.type.startsWith('tool/'))
  const [call] = events()
  assert.equal(call.data.name, 'bash')
  assert.equal(JSON.parse(call.data.arguments).command, 'pwd')
  const end = [tool('tool_call_update', { status: 'completed', rawOutput: {
    output: 'Command exited with code 1.\n\nCommand output:\nnot found', exit_code: 1,
  } }), done('end_turn')]
  await emit(end, 'idle', { from: 2, baseRevision: 1 }, 'delta')
  const merged = events()
  assert.equal(merged.length, 2)
  assert.equal(merged[1].data.message.toolCallId, call.data.callId)
  assert.equal(merged[1].data.message.content[0].text, 'not found\n[exit code: 1]')
  const log = [...start, ...end].map(entry => ({ ...entry, replay: true }))
  await emit(log, 'idle', { capabilities: caps })
  assert.deepEqual(events(), merged)
  await emit(log, 'idle', { capabilities })
  assert.equal(events()[0].data.name, 'pwd')
})

test('agy 按反向请求激活原生问题，回传实际选项值，终端与重连只展示已确认的答复', async t => {
  const caps = { ...capabilities, antigravity: true }
  const { aggregate, calls, emit } = await fixture(t, true, caps)
  const record = new AcpSession(info, () => {})
  const finish = Promise.withResolvers()
  record.useNewSession({ signal: t.signal, agent: { request: () => finish.promise } }, {}, caps)
  await record.prompt('start', [{ type: 'text', text: 'first' }])
  const questions = [
    { question: '选择一个', options: ['(Recommended) A', 'B'] },
    { question: '选择多个', is_multi_select: true, options: ['红', '绿', '蓝'] },
    { question: '备注', options: ['有', '无'] },
  ]
  const toolCallId = 'question-uuid'
  const start = { sessionUpdate: 'tool_call', toolCallId, name: 'ask_question', title: 'Run ask_question',
    status: 'in_progress', rawInput: { questions } }
  record.update(start)
  record.update({ ...start, sessionUpdate: 'tool_call_update', status: 'pending' })
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  const publish = () => emit(record.snapshot.log, record.snapshot.status, { permissions: record.snapshot.permissions, capabilities: caps })
  await publish()
  const { session } = await reference.ready
  const view = session.projections.faceOf('userQuestions').getSnapshot
  assert.deepEqual(view(), { active: [], settled: [] })
  const properties = {}
  for (const [i, { question, options, is_multi_select }] of questions.entries()) {
    const choices = options.map((title, index) => ({ title, const: String(index + 1) }))
    const key = 'q' + (i + 1)
    properties[key] = is_multi_select ? { type: 'array', title: question, items: { anyOf: choices } }
      : { type: 'string', title: question, oneOf: choices }
    properties[key + '_other'] = { type: 'string', title: 'Other' }
  }
  const params = { sessionId: rawId, toolCallId, mode: 'form', requestedSchema: { type: 'object', properties } }
  const response = record.requestPermission('elicitation/create', params, t.signal)
  const other = new AbortController()
  const ordinary = record.requestPermission('elicitation/create', { ...params, toolCallId: 'other' }, other.signal)
  await publish()
  assert.equal(session.acpPermissions.getSnapshot().length, 1)
  assert.equal(session.acpPermissions.getSnapshot()[0].form.fields.length, 6)
  other.abort()
  assert.deepEqual(await ordinary, { action: 'cancel' })
  const [{ callId, questions: pending }] = view().active
  assert.equal(pending[1].multiSelect, true)
  assert.deepEqual(pending[1].options.map(o => o.label), ['红', '绿', '蓝'])
  assert.equal(callId, reference.binding.eventSource.getSnapshot().entries.find(row => row.event.type === 'tool/call').event.data.callId)
  const answers = [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['蓝', '红'], custom: '再加白色' },
    { id: 'q3', selected: [], custom: '文字' }]
  const { requestId } = record.snapshot.permissions[0]
  assert.throws(() => record.settlePermission(requestId, undefined, { answers: [
    { id: 'q1', selected: ['unknown'] }, ...answers.slice(1),
  ] }), { status: 400 })
  assert.deepEqual(await session.answerAcpQuestion(callId, { answers }), { ok: true, value: true })
  const [request] = calls.filter(([, body]) => body.action === 'permission').map(([, body]) => body)
  assert.equal(request.requestId, requestId)
  assert.equal(request.sessionId, rawId)
  record.settlePermission(requestId, undefined, request.answer)
  assert.deepEqual(await response, { action: 'accept', content: { q1: '2', q2: ['3', '1'], q2_other: '再加白色', q3_other: '文字' } })
  assert.throws(() => record.settlePermission(requestId, undefined, request.answer), { status: 404 })
  await publish()
  assert.deepEqual(view(), { active: [], settled: [] })
  assert.equal((await session.answerAcpQuestion(callId, { answers })).value, false)
  record.update({ ...start, sessionUpdate: 'tool_call_update', status: 'completed' })
  finish.resolve({ stopReason: 'end_turn' })
  await pause(0)
  await publish()
  assert.deepEqual(view(), { active: [], settled: [{ callId, answers }] })
  const events = reference.binding.eventSource.getSnapshot().entries.map(row => row.event)
  assert.equal(events.filter(e => e.type === 'user/message').length, 1)
  assert.equal(events.filter(e => e.type === 'tool/call').length, 1)
  assert.deepEqual(JSON.parse(events.find(e => e.type === 'tool/result').data.message.content[0].text).answers, answers)
  await emit([], 'idle')
  assert.deepEqual(view(), { active: [], settled: [] })
})

test('ACP 来源转发权限、配置与取消，并允许同一原生会话继续', async t => {
  const { aggregate, calls, emit } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { session } = await reference.ready
  const options = [{ id: 'mode', type: 'select', currentValue: 'default' }]
  const permissions = [{ requestId: 'ask', toolCall: { toolCallId: 'tool' }, options: [{ optionId: 'allow', kind: 'allow_once' }] }]
  const prompt = { kind: 'prompt', time: 1000, requestId: 'existing', content: [{ type: 'text', text: '正在执行' }] }
  await emit([prompt], 'running', { permissions, configOptions: options })
  assert.deepEqual(session.acpPermissions.getSnapshot(), permissions)
  assert.deepEqual(session.acpConfigOptions.getSnapshot(), options)
  assert.equal((await session.replyPermission('ask', 'allow')).ok, true)
  assert.equal((await session.setConfigOption('mode', 'plan')).ok, true)
  assert.equal((await session.cancel()).ok, true)
  assert.equal(session.getSnapshot().running, true)
  await emit([prompt, done('cancelled')], 'idle')
  assert.equal(session.getSnapshot().running, false)
  assert.equal(session.acpPermissions.getSnapshot().length, 0)
  const outcome = await session.prompt([{ type: 'text', text: '继续' }], 'queue')
  assert.equal(outcome.ok, true)
  const write = calls.filter(([path]) => path === '/web/api/acp/action').map(([, payload]) => payload)
  assert.deepEqual(write.map(({ action, sessionId, cwd }) => [action, sessionId, cwd]),
    ['permission', 'config', 'cancel', 'prompt'].map(action => [action, rawId, cwd]))
  assert.deepEqual([write[0].requestId, write[0].optionId, write[1].configId, write[1].value], ['ask', 'allow', 'mode', 'plan'])
  assert.equal(reference.binding.eventSource.getSnapshot().entries.at(-1).event.data.reason.kind, 'aborted')
})

test('ACP 新建保留原生会话身份，未知发送结果一次提交', async t => {
  const { aggregate, calls, emit, failPrompt } = await fixture(t)
  const created = await aggregate.sessions.create({ workspaceId: workspace.workspaceId, agentPreset: 'harness:grok' })
  assert.equal(created, 'grok:new-raw')
  assert.deepEqual(calls.find(([, body]) => body.action === 'new')[1], { agentId: 'grok', action: 'new', cwd })
  assert.ok(aggregate.sessions.list.getSnapshot().byId[created].blank)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { session } = await reference.ready
  failPrompt()
  assert.equal((await session.prompt([{ type: 'text', text: '结果未知' }], 'queue')).ok, false)
  assert.equal(calls.filter(([, body]) => body.action === 'prompt').length, 1)
})

test('只读 ACP 会话仅显式打开模型菜单时加载，沿用原生目录和选项 ID，切换后更新档位', async t => {
  const { aggregate, emit, installAcpModelPicker } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  const history = { capabilities: { antigravity: true, loadSession: true }, acpManagement: { attached: false } }
  await emit([], 'idle', history)
  const { ctx } = await reference.ready
  const writes = []
  const opened = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const { action, configId, value, sessionId } = JSON.parse(body)
    assert.equal(sessionId, rawId)
    writes.push([action, configId, value])
    if (action === 'options') {
      if (writes.length === 1) return Response.json({ error: '终端占用' }, { status: 409 })
      opened.resolve()
      return Response.json({ revision: 3 })
    }
    if (value === 'bad') return Response.json({ error: '切换失败' }, { status: 409 })
    return Response.json({ accepted: true })
  })
  const native = {}
  const modelDirectories = { directoryFor: () => native }
  const slot = {
    inject(id) {
      const directory = modelDirectories.directoryFor(id)
      return { directory: directory.store, load: () => directory.load(), select: value => directory.select(value) }
    },
    component() {},
  }
  installAcpModelPicker({
    sessions: aggregate.sessions, modelDirectories,
    locale: { bind: () => key => key }, effect: fn => ctx.effect(fn), on: () => () => {},
    slots: { entries: name => name === 'conversation.input.model' ? [slot] : [] },
  }, id => id === displayId)
  const picker = slot.inject(displayId)
  const directory = modelDirectories.directoryFor(displayId)
  assert.equal(modelDirectories.directoryFor(rawId), native)
  assert.equal(picker.directory, directory.store)
  await picker.load() // 全局搜索预热
  assert.deepEqual(writes, [])
  await assert.rejects(directory.load(), /终端占用/)
  assert.equal(directory.store.getSnapshot().status, 'error')
  const loaded = directory.load()
  const again = directory.load()
  await opened.promise
  await emit([], 'opening', { ...history, acpManagement: { attached: true } })
  assert.equal(directory.store.getSnapshot().status, 'loading')
  const models = { category: 'model', id: 'engine', type: 'select', name: 'Model', currentValue: 'a',
    options: ['a', 'b', 'bad'].map(value => ({ value, name: value.toUpperCase() })) }
  const effort = { category: 'thought_level', id: 'thinking', type: 'select', currentValue: 'low',
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }
  const live = { ...history, acpManagement: { attached: true } }
  await emit([], 'idle', { ...live, configOptions: [models, effort] })
  const current = await loaded
  assert.equal((await again).current.model, 'a')
  assert.equal(current.pending, null)
  assert.deepEqual(current.current, { provider: displayId, model: 'a', reasoningEffort: 'low' })
  assert.deepEqual(current.groups[0].models[0].reasoning.efforts.map(item => item.id), ['low', 'high'])
  assert.equal(current.groups[0].models[1].reasoning, undefined)
  assert.equal((await picker.select({ provider: displayId, model: 'a', reasoningEffort: 'high' })).ok, true)
  assert.equal((await directory.select({ provider: displayId, model: 'bad' })).ok, false)
  assert.equal(directory.store.getSnapshot().current.model, 'a')
  assert.equal((await picker.select({ provider: displayId, model: 'b' })).ok, true)
  await emit([], 'idle', { ...live, configOptions: [{ ...models, currentValue: 'b' }] })
  assert.deepEqual((await directory.load()).current, { provider: displayId, model: 'b' })
  assert.equal((await picker.select({ provider: displayId, model: 'a', reasoningEffort: 'high' })).ok, false)
  assert.equal((await picker.select({ provider: rawId, model: 'a' })).ok, false)
  assert.deepEqual(writes, [['options', undefined, undefined], ['options', undefined, undefined],
    ['config', 'thinking', 'high'], ['config', 'engine', 'bad'], ['config', 'engine', 'b']])
})

test('只读模型加载等待观察流时，离开会话会取消等待', async t => {
  const { aggregate, emit } = await fixture(t, true)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  await emit([], 'idle', { capabilities, acpManagement: { attached: false } })
  const { session } = await reference.ready
  t.mock.method(globalThis, 'fetch', async () => Response.json({ revision: 2 }))
  const loading = session.loadConfigOptions()
  await pause(0)
  reference.release()
  await assert.rejects(loading, { name: 'AbortError' })
})

test('ACP 首条发送等待 Host 受理时不提前显示停止，运行中追加消息仍可停止原轮次', async t => {
  const { aggregate, emit } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { session } = await reference.ready
  const send = text => session.prompt([{ type: 'text', text }], 'queue')
  const first = send('开始')
  assert.equal(session.getSnapshot().running, false)
  assert.equal((await first).ok, true)
  assert.equal(session.getSnapshot().running, true)
  const second = send('追加')
  assert.equal(session.getSnapshot().running, true)
  assert.equal((await second).ok, true)
})

test('ACP 提交回执丢失时接纳稍晚到达的 SSE，原生普通输入仍成功', async t => {
  const { aggregate, calls, emit, failPrompt } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { ctx, session } = await reference.ready
  const failed = failPrompt()
  const result = ctx.conversation.sendSession(session, '等待回执', [], 'queue')
  const prompt = await failed
  await pause(0)
  assert.equal(session.getSnapshot().running, false)
  await emit([{ kind: 'prompt', time: 1000, requestId: prompt.requestId, content: prompt.content }, done('end_turn')], 'idle')
  assert.deepEqual(await result, { kind: 'success' })
  assert.equal(calls.filter(([, body]) => body.action === 'prompt').length, 1)
  assert.equal(session.getSnapshot().running, false)
  assert.equal(session.getSnapshot().promptError, null)
})

test('ACP 观察重连只发 GET，未知回执人工重试同正文沿用原提交 ID', async t => {
  const { aggregate, calls, emit, closeWatch, failPrompt } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { ctx, session } = await reference.ready
  const text = '手工核对后重试'
  failPrompt()
  assert.deepEqual(await ctx.conversation.sendSession(session, text, [], 'queue'), { kind: 'error' })
  await closeWatch()
  await emit([], 'idle')
  const posts = () => calls.filter(([, body]) => body.action === 'prompt').map(([, body]) => body)
  assert.equal(calls.filter(([path]) => path.endsWith('/watch')).length, 2)
  assert.equal(posts().length, 1)
  assert.deepEqual(await ctx.conversation.sendSession(session, text, [], 'queue'), { kind: 'success' })
  assert.equal(posts().length, 2)
  assert.equal(posts()[0].requestId, posts()[1].requestId)
  assert.equal(session.getSnapshot().running, false)
})

test('ACP 带附件重试沿用原提交 ID，回执到达前后都结算本次输入栏的附件', async t => {
  const { aggregate, calls, emit, failPrompt } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { session } = await reference.ready
  for (const early of [false, true]) {
    const outcomes = []
    const text = early ? '已有回执' : '等待回执'
    const image = { type: 'image', mediaType: 'image/png', data: 'YWJj' }
    const send = () => {
      const { requestId } = session.beginSubmission({ mode: 'queue', text, attachments: [image],
        onAccept: () => outcomes.push('accepted'), onRetire: result => outcomes.push(result.reason) })
      return session.prompt([image, { type: 'text', text }], 'queue', undefined, requestId)
    }
    const failed = failPrompt()
    assert.equal((await send()).ok, false)
    const { requestId } = await failed
    const confirm = () => emit([], 'idle', { acceptedRequestIds: [requestId] })
    if (early) await confirm()
    const count = calls.length
    assert.equal((await send()).ok, true)
    if (early) assert.equal(calls.length, count)
    else {
      assert.equal(calls.at(-1)[1].requestId, requestId)
      assert.equal(session.getSnapshot().pendingSubmissions[0]?.requestId, requestId)
      await confirm()
    }
    assert.deepEqual(outcomes, ['failed', 'accepted', 'observed'])
    assert.deepEqual(session.getSnapshot().pendingSubmissions, [])
  }
})

test('ACP 原生重放后用权威回执核对结果，已接纳的人工重试不再提交', async t => {
  const { aggregate, calls, emit, failPrompt } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { ctx, session } = await reference.ready
  const text = '读取原生历史后确认'
  failPrompt()
  assert.deepEqual(await ctx.conversation.sendSession(session, text, [], 'queue'), { kind: 'error' })
  const posts = () => calls.filter(([, body]) => body.action === 'prompt').map(([, body]) => body)
  const [{ requestId }] = posts()
  await emit([update('user_message_chunk', text, true), update('agent_message_chunk', '原生回复', true)],
    'idle', { acceptedRequestIds: [requestId] })
  assert.deepEqual(await ctx.conversation.sendSession(session, text, [], 'queue'), { kind: 'success' })
  assert.equal(posts().length, 1)
  assert.equal(session.getSnapshot().running, false)
})

test('ACP 已受理另一轮后，相同正文作为新消息发送', async t => {
  const { aggregate, calls, emit, failPrompt } = await fixture(t)
  const reference = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => reference.release())
  await emit([], 'idle')
  const { ctx, session } = await reference.ready
  const send = text => ctx.conversation.sendSession(session, text, [], 'queue')
  const posts = () => calls.filter(([, body]) => body.action === 'prompt').map(([, body]) => body)
  failPrompt()
  assert.deepEqual(await send('继续'), { kind: 'error' })
  const [{ requestId: original }] = posts()
  await emit([], 'idle', { acceptedRequestIds: [original] })
  assert.deepEqual(await send('另一轮'), { kind: 'success' })
  const other = posts().at(-1).requestId
  await emit([], 'idle', { acceptedRequestIds: [original, other] })
  assert.deepEqual(await send('继续'), { kind: 'success' })
  assert.equal(posts().length, 3)
  assert.notEqual(posts().at(-1).requestId, original)
  assert.deepEqual(posts().at(-1).content, [{ type: 'text', text: '继续' }])
})

test('取消一个 ACP 历史等待者只释放自己的引用', async t => {
  const { aggregate, calls, emit } = await fixture(t)
  const waiter = new AbortController()
  const pending = aggregate.sessions.retain(displayId, { source: 'recentViews', connection: true, signal: waiter.signal })
  const current = aggregate.sessions.retain(displayId, { source: 'mainView' })
  t.after(() => current.release())
  waiter.abort()
  await assert.rejects(Promise.race([pending.ready, pause(100).then(() => { throw new Error('取消后仍在等待历史') })]), { name: 'AbortError' })
  const retained = aggregate.sessions.retainInfo(displayId).getSnapshot()
  assert.deepEqual({ ...retained.retainedBy }, { mainView: 1 })
  assert.equal(retained.connectionCount, 1)
  await emit([update('user_message_chunk', '保留当前会话', true)], 'idle')
  assert.equal((await current.ready).sessionId, displayId)
  assert.equal(calls.filter(([path]) => path === '/web/api/acp/watch').length, 1)
})

test('OpenCode 目录初次看到原生旧回执就标未读，待答类型随另一端切换和撤销', async t => {
  const caps = { ...capabilities, opencode: true }
  const { source: { sessions }, aggregate, watches } = await fixture(t, false, caps, opencode)
  const row = { ...info, sessionId: 'ses_wait', idle: 200, readThrough: 100, webWaiting: 'approval' }
  const other = { ...info, sessionId: 'ses_unknown', idle: 200 }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sessions: [row, other], capabilities: caps }))
  const current = () => aggregate.sessions.list.getSnapshot().byId['work:ses_wait']
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), ['ses_wait'])
  assert.equal(current().webWaiting, 'approval')
  row.readThrough = row.idle
  row.webWaiting = 'question'
  await sessions.refresh()
  assert.deepEqual(sessions.unreadIds(), [])
  assert.equal(current().webWaiting, 'question')
  delete row.webWaiting
  await sessions.refresh()
  assert.equal(current().webWaiting, undefined)
  assert.equal(watches.length, 0)
})

test('OpenCode 原生目录已删除的空白和运行中会话不再保留或复用', async t => {
  const caps = { ...capabilities, opencode: true }
  const { source: { sessions } } = await fixture(t, true, caps, opencode)
  const blank = await sessions.create({ cwd })
  const rows = [{ ...info, running: true }, { sessionId: blank, cwd, blank: true }]
  t.mock.method(globalThis, 'fetch', async url => url.pathname.endsWith('/sessions')
    ? Response.json({ sessions: rows, capabilities: caps })
    : Response.json({ session: { sessionId: 'replacement', cwd } }))
  await sessions.refresh()
  assert.equal(await sessions.create({ cwd }), blank)
  rows.length = 0
  await sessions.refresh()
  assert.deepEqual(sessions.list.getSnapshot().ids, [])
  assert.equal(await sessions.create({ cwd }), 'replacement')
})
