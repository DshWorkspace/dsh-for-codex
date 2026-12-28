import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build, transformSync } from 'esbuild'
import { patchedDshSource } from '../scripts/patched-dsh-source.mjs'
import { createAssistantText } from '../src/host/assistant-text.mjs'
import { projectCodexTurns } from '../src/client/native-chat/events.js'
import { createAcpEventProjector } from '../src/client/native-acp/events.js'
import { fileAttachmentInput } from '../src/shared/file-attachments.js'
import { delegatedPrompt } from '../src/shared/codex-delegation.js'
import { openWorkspaceCache } from '../src/client/native-dsh/workspace-cache.js'
import { createHarnessControllers } from '../src/client/native-dsh/harness-controllers.js'
import { filterWorkspaceRows } from '../src/client/native-dsh/aggregate-workspace-filter.js'

const storeModule = `data:text/javascript,${encodeURIComponent(`
  export function defineStore() { throw new Error('此测试只装配无 DOM 的 DSH 消费者') }
  export function notifySubscribers(listeners) { for (const notify of [...listeners]) notify() }
  export function createSnapshotStore(initial) {
    let value = initial
    const listeners = new Set()
    function set(next) { value = next; for (const notify of listeners) notify() }
    return { getSnapshot: () => value, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }, set,
      update(edit) { const next = structuredClone(value); edit(next); set(next) } }
  }
`)}`
const liveWatchModule = `data:text/javascript,${encodeURIComponent(`
  export let openLiveWatch
  export function mockOpenLiveWatch(watch) { openLiveWatch = watch }
`)}`
let loadPatchedImage
const attachmentSource = await patchedDshSource('@deepseek-ai/dsh-client-ui-attachment', './dsh-message-image.patch')
attachmentSource.setup({ onLoad: (_, load) => { loadPatchedImage = load } })
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-client-store') return { shortCircuit: true, url: storeModule }
    if (specifier === './live-watch.js' || specifier === '../live-watch.js') return { shortCircuit: true, url: liveWatchModule }
    if (specifier.endsWith('/chat/StatsPills.tsx')) return { shortCircuit: true, url: 'data:text/javascript,export const formatDuration = null' }
    if (specifier.endsWith('/components/ToolRow.tsx')) return { shortCircuit: true, url: 'data:text/javascript,export const ToolRow = null' }
    const source = {
      '@deepseek-ai/dsh-client-ui-primitives': `export const Button = null, DisclosureRow = null, IconApiOutlineMedium = null,
        IconChevronDownOutlineRegular = null, IconQuestionOutlineRegular = null, IconRefreshOutlineRegular = null,
        InspectButton = null, TextShimmer = null, DraggableImage = 'img', IconLoadingOutlineRegular = null, ImageLightbox = 'lightbox',
        InlineEditor = null, Modal = null, Tag = null, Toast = null, IconCheckOutlineRegular = null,
        IconChevronUpOutlineRegular = null, IconCloseOutlineRegular = null, FileTypeIcon = null, fileSizeText = null,
        IconEditOutlineRegular = null, IconQueueOutlineRegular = null, IconSendOutlineRegular = null,
        IconApiOutlineRegular = null, IconBrowseOutlineRegular = null, IconCodeOutlineRegular = null, IconGlobeOutlineRegular = null,
        IconSparkleRegular = null, IconSearchOutlineRegular = null, IconAgentsOutlineRegular = null, IconTerminalOutlineRegular = null,
        IconTrashOutlineRegular = null, Tooltip = null, MarkdownText = 'markdown',
        useMarkdownDelegate = () => ({ fileImages: { resolve: path => '/api/file?path=' + encodeURIComponent(path) } })`,
      react: `export const createElement = (type, props, ...children) => ({ type, props, children }), cloneElement = null, isValidElement = null;
        export const useState = value => [value, () => {}], useCallback = fn => fn, useEffect = () => {}, useId = null, useLayoutEffect = null,
          useMemo = read => read(), useRef = value => ({ current: value }), useSyncExternalStore = null`,
      'react/jsx-runtime': 'export const Fragment = Symbol(), jsx = (type, props) => ({ type, props }), jsxs = jsx',
      'react-dom': 'export const flushSync = publish => publish()',
    }[specifier.replace(/\/client$/, '')]
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
    if (!loader) return next(url, context)
    const source = loadPatchedImage({ path: fileURLToPath(url) })?.contents ?? readFileSync(new URL(url), 'utf8')
    const { code } = transformSync(source, { loader, jsx: 'automatic' })
    return { format: 'module', shortCircuit: true, source: code }
  },
})
const { provideSessionSource } = await import('../src/client/native-dsh/session-source.jsx')
const { createCodexHistory } = await import('../src/client/native-dsh/session-events.js')
const { createSessionInput } = await import('../src/client/native-dsh/session-input.js')
const { createCodexControllers } = await import('../src/client/native-dsh/controllers.js')
const { createHistoryCatalog } = await import('../src/client/catalog.js')
const { projectCatalog } = await import('../src/client/native-dsh/catalog.js')
const { installPermissions } = await import('../src/client/native-dsh/permissions.js')
const { installWorkspaceLinks } = await import('../src/client/native-dsh/workspace-links.jsx')
const { installWorkspacePreview } = await import('../src/client/native-dsh/workspace-preview.js')
const { installComposer } = await import('../src/client/native-dsh/composer.jsx')
const { installSubmissionPreview } = await import('../src/client/native-dsh/submission-preview.jsx')
const { installInlineAudio } = await import('../src/client/native-dsh/inline-audio.jsx')
const { installNativeQuestions } = await import('../src/client/native-dsh/question-ui.jsx')
const { AskQuestionRow } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/ask-question-row.tsx')
const { toolDefinition } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/tool.ts')
const { installAntigravityToolRows } = await import('../src/client/native-acp/antigravity-tool-rows.jsx')
const { installCodexMcpSettings } = await import('../src/client/native-dsh/codex-mcp-settings.jsx')
const { SubagentReadOnlyComposer } = await import('@deepseek-ai/dsh-client-ui-subagent/src/client/SubagentReadOnlyComposer.tsx')
const { zh: subagentCopy } = await import('@deepseek-ai/dsh-client-ui-subagent/src/client/locales.ts')
hook.deregister()
const { createSnapshotStore } = await import(storeModule)
const { mockOpenLiveWatch } = await import(liveWatchModule)

function provideCodexControllers(ctx, catalog) {
  const controllers = createCodexControllers(ctx, catalog)
  provideSessionSource(ctx, controllers)
  controllers.start()
}

test('聚合页的 Codex 目录就绪时由 DSH 导航继续恢复原会话', () => {
  const opened = []
  const store = createSnapshotStore({
    projects: [], threads: [{ id: 'same-id', cwd: '/workspace' }], workspacePaths: {},
    newThreadIds: [], childThreads: {},
  })
  const uiWorkspace = {
    selection: createSnapshotStore({ sessionId: 'same-id' }),
    openSession: sessionId => opened.push(sessionId),
  }
  const ctx = {
    slots: { subscribe() {} },
    effect: install => install(),
    inject(_dependencies, install) { install({ ...ctx, uiWorkspace }) },
  }
  const codex = createCodexControllers(ctx, { store }, undefined, undefined, true)
  codex.start()
  assert.deepEqual(opened, [])
  assert.equal(codex.sessions.list.getSnapshot().phase, 'ready')
  assert.deepEqual(codex.sessions.list.getSnapshot().ids, ['same-id'])
})

test('目录预览保留已有项目和会话目录的草稿活动，不缓存只有草稿的临时目录', t => {
  mockTransport(t)
  const saved = new Map()
  window.localStorage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }
  const open = () => openWorkspaceCache('preview', ['codex'])
  const draft = (id, cwd, createdAt) => ({ id, cwd, createdAt, blank: true, status: { type: 'idle' } })
  const { sessions, workspaces } = projectCatalog({
    workspaceCatalogReady: true, projects: [{ id: 'p', name: 'Project', roots: [{ path: '/project' }] }],
    threads: [{ ...draft('project', '/project', 15), projectId: 'p' }, draft('temporary', '/temp', 30),
      draft('new', '/existing', 20), { id: 'old', cwd: '/existing', updatedAt: 10 }],
  })
  const source = { id: 'codex', sessions: { list: createSnapshotStore(sessions) },
    workspaces: { list: createSnapshotStore(workspaces) } }
  const ctx = { effect(install) { this.dispose = install() } }
  installWorkspacePreview(ctx, open(), [source])
  ctx.dispose()
  const rows = open().update([], new Set())
  assert.deepEqual(rows.map(row => [row.path, row.lastSessionActivityAt]), [['/project', 15000], ['/existing', 20000]])

  // 同一条临时草稿所在的目录已在另一来源登记时，两种来源都应能筛到预览行。
  const dsh = { id: 'dsh',
    sessions: { list: createSnapshotStore({ phase: 'ready', ids: [], byId: {} }) },
    workspaces: { list: createSnapshotStore({ phase: 'ready', state: 'idle', archivedSessionIds: [], pinnedSessionIds: [],
      items: [{ workspaceId: 'native', path: '/temp', title: 'Native', sessionIds: [] }] }) },
  }
  const combined = createHarnessControllers([dsh, source], undefined, 'dsh', { workspaceOrder: createSnapshotStore([]) })
  const aggregate = () => openWorkspaceCache('aggregate', ['dsh', 'codex'])
  installWorkspacePreview(ctx, aggregate(), [dsh, source], combined)
  ctx.dispose()
  const preview = aggregate().update([], new Set())
  const filtered = id => filterWorkspaceRows(preview, { byId: {} }, () => false, { archivedSessionIds: [] }, [id], () => [])
    .find(row => row.path === '/temp')
  assert.equal(filtered('dsh').lastSessionActivityAt, undefined)
  assert.equal(filtered('codex')?.lastSessionActivityAt, 30000)
})

test('归档清单补齐后，聚合工作区和刷新预览都保留已登记项目及有草稿的目录', t => {
  mockTransport(t)
  const saved = new Map()
  window.localStorage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }
  const open = () => openWorkspaceCache('aggregate', ['codex'])
  const state = {
    projects: [{ id: 'p', name: 'Project', roots: [{ path: '/project' }] }],
    threads: [{ id: 'draft', cwd: '/draft', blank: true, createdAt: 12, status: { type: 'idle' } }],
  }
  const first = projectCatalog(state)
  const source = { id: 'codex', sessions: { list: createSnapshotStore(first.sessions) },
    workspaces: { list: createSnapshotStore(first.workspaces) } }
  const combined = createHarnessControllers([source], undefined, 'codex', { workspaceOrder: createSnapshotStore([]) })
  const ctx = { effect(install) { this.dispose = install() } }
  installWorkspacePreview(ctx, open(), [source], combined)
  const paths = (items, list, archivedSessionIds, targets) => filterWorkspaceRows(items, list, () => true,
    { archivedSessionIds, archivedFilter: 'default' }, ['codex'], targets).map(item => item.path).sort()
  function live() {
    const { items, archivedSessionIds } = combined.workspaces.list.getSnapshot()
    return paths(items, combined.sessions.list.getSnapshot(), archivedSessionIds, combined.workspaceTargets)
  }
  assert.deepEqual(live(), ['/draft', '/project'])
  const complete = projectCatalog({ ...state, workspaceCatalogReady: true, threads: [
    ...state.threads, { id: 'one', projectId: 'p', cwd: '/project', archived: true },
    { id: 'two', cwd: '/draft', archived: true }, { id: 'three', cwd: '/inferred', archived: true },
  ] }, state, first)
  source.sessions.list.set(complete.sessions)
  source.workspaces.list.set(complete.workspaces)
  ctx.dispose()
  assert.deepEqual(live(), ['/draft', '/project'])
  assert.deepEqual(paths(open().update([], new Set()), { byId: {} }, [], () => []), ['/draft', '/project'])
})

test('千条会话的已读、状态和选中变化只更新相关行，移动时保留其他工作区', t => {
  const threads = Array.from({ length: 1200 }, (_, i) => ({
    id: 't' + i, cwd: '/project-' + i % 80, updatedAt: i, name: '记录' + i, status: { type: 'idle' },
  }))
  const store = createSnapshotStore({ projects: [], threads, workspacePaths: {}, newThreadIds: [], childThreads: {} })
  const ctx = { slots: { subscribe() {} }, effect: install => install(), inject() {} }
  const codex = createCodexControllers(ctx, { store }, undefined, undefined, true)
  codex.start()
  const list = codex.sessions.list
  const spaces = codex.workspaces.list
  const actors = t.mock.fn()
  const groups = t.mock.fn()
  t.after(list.subscribe(actors))
  t.after(spaces.subscribe(groups))
  const before = list.getSnapshot()
  const initial = spaces.getSnapshot()
  const set = fields => store.set({ ...store.getSnapshot(), ...fields })
  set({ unreadIds: ['t5'] })
  assert.equal(actors.mock.callCount(), 0)
  assert.equal(groups.mock.callCount(), 0)
  const active = { ...threads[5], status: { type: 'active' } }
  set({ threads: threads.with(5, active) })
  const running = list.getSnapshot()
  assert.equal(running.byId.t5.running, true)
  assert.equal(running.ids, before.ids)
  assert.deepEqual(running.ids.filter(id => running.byId[id] !== before.byId[id]), ['t5'])
  set({ threads: threads.with(5, { ...active, status: { ...active.status } }) })
  assert.equal(actors.mock.callCount(), 1)
  set({ selected: active })
  assert.equal(list.getSnapshot().byId.t5.retainedBy.mainView, 1)
  assert.equal(spaces.getSnapshot(), initial)
  assert.equal(groups.mock.callCount(), 0)
  set({ threads: threads.with(5, { ...active, cwd: '/elsewhere' }) })
  const moved = spaces.getSnapshot()
  assert.equal(moved.items.find(row => row.path === '/project-5').sessionIds.includes('t5'), false)
  assert.deepEqual(moved.items.find(row => row.path === '/elsewhere').sessionIds, ['t5'])
  assert.equal(moved.items.find(row => row.path === '/project-7'), initial.items.find(row => row.path === '/project-7'))
  assert.equal(groups.mock.callCount(), 1)
})

test('新建、选中和移除草稿时不重新读取无关会话的标题', () => {
  let reads = 0
  const kept = { id: 'kept', cwd: '/repo', get name() { reads++; return '保留' } }
  const open = { id: 'open', cwd: '/repo', name: '打开' }
  const state = { projects: [], threads: [kept, open], selected: open }
  const initial = projectCatalog(state)
  const draft = { id: 'draft', cwd: '/repo', blank: true, status: { type: 'idle' }, createdAt: 10 }
  const added = { ...state, threads: [...state.threads, draft] }
  reads = 0
  const created = projectCatalog(added, state, initial)
  assert.deepEqual(created.workspaces.items[0].sessionIds, ['kept', 'open', 'draft'])
  assert.equal(created.sessions.byId.draft.blank, true)
  assert.equal(created.sessions.byId.open.retainedBy.mainView, 1)
  const selected = { ...added, selected: draft }
  const visible = projectCatalog(selected, added, created)
  assert.equal(visible.sessions.byId.draft.retainedBy.mainView, 1)
  assert.deepEqual(visible.sessions.byId.open.retainedBy, {})
  assert.equal(visible.workspaces, created.workspaces)
  const removed = projectCatalog(state, selected, visible)
  assert.equal(removed.sessions.byId.kept, initial.sessions.byId.kept)
  assert.equal(removed.sessions.byId.draft, undefined)
  assert.deepEqual(removed.workspaces.items[0].sessionIds, ['kept', 'open'])
  assert.equal(reads, 0)
})

test('混排页的原生问答按发起会话交回 DSH', async t => {
  const nativeAnswer = t.mock.fn(async () => ({ ok: true, value: true }))
  const questions = Object.create({ answer: nativeAnswer })
  const ctx = {
    effect: install => { const stop = install(); if (stop) t.after(stop) },
    get: name => { assert.equal(name, 'remote.userQuestions'); return questions },
    locale: { register() {}, bind: () => key => key },
    slots: { inject() {}, entries: () => [] },
    on: () => () => {},
    inject(deps, install) { if (deps.includes('sessions')) install(this) },
    sessions: { binding: () => undefined },
  }
  installNativeQuestions(ctx, id => id.startsWith('codex:') ? id.slice(6) : undefined)
  t.after(() => assert.equal(questions.answer, nativeAnswer))
  const form = { answers: [{ id: 'answer', selected: ['first'] }] }
  assert.deepEqual(await questions.answer('same-id', 'same-call', form), { ok: true, value: true })
  assert.deepEqual(nativeAnswer.mock.calls.map(call => call.arguments), [['same-id', 'same-call', form]])
})

function mockTransport(t, sources = []) {
  const original = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = new EventTarget()
  globalThis.document = { baseURI: 'http://127.0.0.1:3190/' }
  mockOpenLiveWatch((threadId, options, lifetime) => {
    sources.push({
      threadId, options,
      get closed() { return lifetime.aborted || undefined },
      onmessage: ({ data }) => options.receive(JSON.parse(data), lifetime),
      onopen: () => options.changeMode?.('connecting', lifetime),
      onerror: () => options.changeMode?.('disconnected', lifetime),
      checkpoint: cursor => options.checkpoint?.(cursor, lifetime),
    })
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    mockOpenLiveWatch(undefined)
    Object.assign(globalThis, original)
  })
  return () => sources.at(-1)
}

function mockInsecureWebCrypto(t) {
  document.baseURI = 'http://dsh-lan.test:3190/'
  const getRandomValues = crypto.getRandomValues.bind(crypto)
  t.mock.getter(globalThis, 'crypto', () => ({ getRandomValues }))
}

function turn(id, status, items) {
  return { id, status, startedAt: 100, items }
}

const ask = { id: 'ask', type: 'userMessage', content: [{ type: 'text', text: 'native question' }] }
const answer = { id: 'answer', type: 'agentMessage', text: 'native reply' }

test('Codex 取消历史等待只释放对应引用，迟到的首帧不执行已取消的操作', async t => {
  const source = mockTransport(t)
  const thread = { id: 's', cwd: '/project', status: { type: 'idle' } }
  const store = createSnapshotStore({ threads: [thread], newThreadIds: [], projects: [], workspacePaths: {}, childThreads: {} })
  const ctx = {
    effect: install => t.after(install()),
    plugin() {
      const stops = []
      const ctx = { effect: install => stops.push(install()), extend: extra => ({ ...ctx, ...extra }) }
      return { ctx, dispose() { for (const stop of stops.reverse()) stop?.() } }
    },
  }
  const { sessions } = createCodexControllers(ctx, { store, loadChildren() {}, select() {} }, undefined, undefined, true)
  const info = sessions.retainInfo(thread.id)
  const active = sessions.retain(thread.id, { source: 'mainView', facets: { conversation: true } })
  const waiter = new AbortController()
  const operation = t.mock.fn()
  const pending = sessions.using(thread.id, { source: 'skillCatalog', signal: waiter.signal }, operation)
  const released = sessions.retain(thread.id, { source: 'sidebarView' })
  released.release()
  const cancelled = assert.rejects(pending, { name: 'AbortError' })
  const dropped = assert.rejects(released.ready, { name: 'AbortError' })
  waiter.abort()
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', page: { data: [] } }) })
  await Promise.all([active.ready, cancelled, dropped])
  assert.equal(operation.mock.callCount(), 0)
  assert.equal(info.getSnapshot().connectionCount, 1)
  assert.equal(info.getSnapshot().retainedFacets.conversation, 1)
  assert.ok(!source().closed)
  active.release()
  assert.equal(info.getSnapshot().referenceCount, 0)
  assert.equal(source().closed, true)
  assert.throws(() => sessions.retain(thread.id, { source: 'mainView', signal: waiter.signal }), { name: 'AbortError' })
  assert.equal(sessions.binding(thread.id), undefined)
})

test('dsh-context 复用原生聊天序号，晚到调用与历史分页不会错配正文，重连清除时间线', async t => {
  const source = mockTransport(t)
  const slots = { entries: name => name === 'conversation.input.overlay' ? [{ options: { id: 'context-modal' } }] : [] }
  const { session, events } = createCodexHistory({ slots, effect: install => t.after(install()) }, { id: 'thread' })
  assert.equal(source().options.contextTimeline, true)
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const view = session.projections.faceOf('contextTimeline')
  const updates = t.mock.fn()
  t.after(view.subscribe(updates))
  const command = { type: 'commandExecution', id: 'c', command: 'pwd', aggregatedOutput: 'folder', status: 'completed' }
  const old = turn('old', 'completed', [{ ...ask, id: 'first' }, { ...answer, id: 'old-answer' }])
  await send({ type: 'snapshot', mode: 'live', page: { nextCursor: 'older', data: [
    turn('active', 'inProgress', [ask, command, { type: 'contextCompaction', id: 'compact', completedAtMs: 105000 }]),
  ] } })
  const usage = { uncachedInputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 5, outputTokens: 10 }
  const context = { system: 80, user: 40, tools: 20, assistant: 10, inject: 30, tool: 0 }
  const previous = { index: 0, time: 1000, messageId: 'old-answer', usage, context }
  const tools = { index: 0, time: 101000, tools: [{ id: 'c' }], usage, context }
  await send({ type: 'rollout-facts', contextComposition: context, turnContexts: {
    active: { turn: 2, compactions: [{ after: 1, time: 105000, retained: ['ask'] }] }, old: { turn: 1 },
  }, turnModelCalls: { old: [previous], active: [tools] } })
  const start = view.getSnapshot()
  assert.equal(start.detailRev, undefined)
  assert.equal(start.current.total, 180)
  assert.equal(start.requests[0].turn, 1)
  assert.ok(start.requests[0].seq < events.getSnapshot().entries[0].event.seq)
  const seq = type => events.getSnapshot().entries.find(entry => entry.event.type === type).event.seq
  assert.equal(start.requests[1].seq, seq('tool/call'))
  assert.equal(start.events[0].seq, seq('compaction/end'))
  assert.deepEqual(start.nodes.map(node => node.seq), [seq('user/message')])
  assert.deepEqual(start.archive.map(n => [n.tool, n.seq, n.gone]), [['bash', seq('tool/result'), seq('compaction/end')]])
  await send({ type: 'change', turn: { id: 'active' }, items: [answer] })
  const last = { index: 1, messageId: 'answer', time: 106000, usage, context }
  await send({ type: 'rollout-facts', turnModelCalls: { active: [last] } })
  const next = view.getSnapshot()
  assert.deepEqual(next.current, start.current)
  assert.equal(next.requests.length, 3)
  assert.equal(next.requests[2].seq, seq('assistant/message'))
  assert.deepEqual(next.nodes.map(node => node.text), ['native question', 'native reply'])
  assert.deepEqual(next.requests.map(r => [r.turn, r.step, r.prompt, r.cacheRead, r.output]),
    [[1, 1, 255, 200, 10], [2, 1, 255, 200, 10], [2, 2, 255, 200, 10]])
  globalThis.fetch = async () => Response.json({ data: [old], nextCursor: null })
  await session.loadOlder()
  const loaded = view.getSnapshot()
  assert.equal(loaded.requests[0].seq, seq('assistant/message'))
  assert.equal(loaded.requests[2].seq, next.requests[2].seq)
  assert.equal(loaded.archive.length, 3)
  assert.equal(loaded.counts.compactions, 1)
  assert.equal(loaded.toolCalls, 1)
  assert.equal(start.requests.length, 2)
  assert.ok(updates.mock.callCount() > 0)
  await send({ type: 'rollout-facts', turnContexts: { active: null }, turnModelCalls: { active: null } })
  assert.equal(view.getSnapshot().requests.length, 1)
  assert.equal(view.getSnapshot().events.length, 0)
  await source().onopen()
  assert.equal(view.getSnapshot().requests.length, 0)
  assert.equal(view.getSnapshot().current.total, 0)
})

test('回退换文件清空上下文后，dsh-context 可继续读取保留的对话和下一轮数据', async t => {
  const source = mockTransport(t)
  const slots = { entries: name => name === 'conversation.input.overlay' ? [{ options: { id: 'context-modal' } }] : [] }
  const { session } = createCodexHistory({ slots, effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const view = session.projections.faceOf('contextTimeline')
  const kept = turn('kept', 'completed', [ask, answer])
  const removed = turn('removed', 'completed', [{ ...ask, id: 'later' }])
  await send({ type: 'snapshot', mode: 'live', page: { data: [removed, kept] } })
  await send({ type: 'rollout-facts', contextComposition: { user: 42 }, turnContexts: { kept: { turn: 1 }, removed: { turn: 2 } } })
  assert.equal(view.getSnapshot().current.total, 42)
  const unsubscribe = view.subscribe(() => view.getSnapshot())
  await send({ type: 'snapshot', mode: 'live', replace: true, page: { data: [kept] } })
  await send({ type: 'rollout-facts', contextComposition: null, turnContexts: { kept: null, removed: null } })
  unsubscribe()
  assert.equal(view.getSnapshot().current.total, 0)
  assert.deepEqual(view.getSnapshot().nodes.map(node => node.text), ['native question', 'native reply'])
  assert.equal(session.getSnapshot().openState, 'open')
  await send({ type: 'rollout-facts', contextComposition: { system: 8, user: 4 } })
  assert.equal(view.getSnapshot().current.total, 12)
})

test('子会话按原生能力开启输入、插话和继续队列，保留父子地址', async t => {
  const source = mockTransport(t)
  const child = { id: 'child', cwd: '/child', parentThreadId: 'parent', status: { type: 'idle' },
    source: { subAgent: { thread_spawn: { agent_path: '/root/check' } } } }
  const store = createSnapshotStore({ selected: child, childThreads: { child } })
  const { session } = createCodexHistory({ effect: install => t.after(install()) }, child, { store, setStatus() {} })
  assert.equal(session.workingDirectory(), child.cwd)
  assert.equal(session.executionWorkingDirectory(), child.cwd)
  await Promise.resolve()
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const snapshot = fields => emit({ type: 'snapshot', mode: 'live', status: child.status, page: { data: [] }, ...fields })
  const useSession = select => select(session.getSnapshot())
  const useProjection = (key, select = value => value) => select(session.projections.faceOf(key).getSnapshot())
  let block
  let continueQueue
  let starts = 0
  const nativeQueue = () => null
  const dock = { options: { id: 'queue' }, component: nativeQueue, inject: () => ({}) }
  const readonly = { locale: 'subagent', component: SubagentReadOnlyComposer }
  const locales = new Map()
  Object.assign(document, { createElement: () => ({ remove() {} }), head: { append() {} } })
  installComposer({
    on: () => () => {},
    slots: { entries: () => [] },
    locale: { bind: name => key => locales.get(name)?.[key], subscribe: () => () => {},
      register: (name, { zh }) => { locales.set(name, zh) } },
    effect: activate => { const dispose = activate(); if (dispose) t.after(dispose) },
    inject(services, install) {
      if (services.includes('uiSession')) install({
        conversation: { blocks: { set: (id, value) => { block = value }, forget() {} } },
        uiSession: { provide: binding => binding.resolve({ sessionId: child.id, session,
          ctx: { effect: activate => t.after(activate()) } }) },
      })
      if (services.length === 1) install({
        slots: { inject: (name, activate) => activate(), register: (options, component) => { continueQueue = component },
          entries: name => [name === 'conversation.composer' ? readonly : dock] },
          sessions: { binding: id => id === child.id ? { session } : undefined },
        effect: activate => t.after(activate()), on: () => () => {},
      })
    },
  })
  const continueButton = () => continueQueue({ useSession, useProjection, t: key => key, startQueue: () => { starts++ } })
  const queueAddress = () => {
    const queue = dock.component({ ...dock.inject(child.id), useSession, useProjection })
    return queue.type(queue.props).props.children[0].props.useSession(state => state.subagent.address)
  }
  assert.equal(dock.component(dock.inject('dsh-session')).type, nativeQueue)
  const address = () => session.getSnapshot().subagent.address
  function readOnlyNotice() {
    const output = readonly.component({ session: session.getSnapshot(), matched: { reason: 'unknown' }, t: key => subagentCopy[key] })
    const notice = typeof output.type === 'function' ? output.type(output.props) : output
    return notice.props.children.map(element => element.props.children)
  }
  assert.deepEqual(readOnlyNotice(), [subagentCopy['readonly.title'], subagentCopy['readonly.unknown.body']])
  await snapshot({})
  await emit({ type: 'queue', submissions: [{ id: 'queued', input: [{ type: 'text', text: '待发' }] }] })
  assert.equal(block.reason, '此会话无法直接发送消息')
  assert.deepEqual(readOnlyNotice(), ['此子智能体暂时只读', 'Codex 尚未提供此子会话的直接输入能力。'])
  assert.equal(continueButton(), null)
  assert.equal(queueAddress().mode, 'unknown')

  await snapshot({ canAcceptDirectInput: true })
  assert.equal(block, undefined)
  assert.deepEqual(address(), { parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' })
  assert.equal(queueAddress().mode, 'continuable')
  await continueButton().props.onClick()
  assert.equal(starts, 1)

  await snapshot({ canAcceptDirectInput: true, status: { type: 'active' }, page: { data: [turn('child-turn', 'inProgress', [ask])] } })
  assert.equal(session.getSnapshot().running, true)
  assert.equal(queueAddress().mode, 'continuable')
  assert.equal(continueButton(), null)

  await snapshot({ canAcceptDirectInput: true, archived: true })
  assert.equal(address().mode, 'continuable')
  assert.equal(queueAddress().mode, 'unknown')
  assert.equal(continueButton().props.children, 'unarchiveAndContinue')

  await snapshot({ canAcceptDirectInput: false, archived: false })
  assert.equal(block.reason, '此会话无法直接发送消息')
  assert.deepEqual(readOnlyNotice(), ['此子智能体为只读', 'Codex 不允许直接向此子智能体发送消息。'])
  assert.equal(queueAddress().mode, 'unknown')
  assert.equal(continueButton(), null)

  // 子代理在 CLI 中加载或卸载时，目录会收到原生状态和最新线程摘要。
  store.update(state => { state.childThreads.child.canAcceptDirectInput = true })
  assert.equal(block, undefined)
  assert.equal(address().mode, 'continuable')
  store.update(state => { state.childThreads.child.canAcceptDirectInput = null })
  assert.equal(block.reason, '此会话无法直接发送消息')
  assert.equal(address().mode, 'unknown')
  assert.deepEqual(readOnlyNotice(), ['此子智能体暂时只读', 'Codex 尚未提供此子会话的直接输入能力。'])
})

test('保存默认模型后，已打开的新会话草稿重读其工作目录的模型', async t => {
  mockTransport(t)
  const cwd = '/workspace/draft'
  let selection = { provider: 'openai', model: 'first', reasoningEffort: 'low' }
  const requests = []
  globalThis.fetch = async url => {
    requests.push([url.pathname, url.searchParams.get('cwd')])
    return Response.json({ default: selection })
  }
  const { session } = createCodexHistory({ effect: install => t.after(install()) },
    { id: 'web-new-draft', cwd, localDraft: true, status: { type: 'idle' } })
  const projected = session.projections.faceOf('modelSelection')
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  assert.deepEqual(projected.getSnapshot().next, selection)
  selection = { provider: 'openai', model: 'saved', reasoningEffort: 'high' }
  window.dispatchEvent(new Event('dsh-codex-model-default-changed'))
  await settle()
  assert.deepEqual(projected.getSnapshot().next, selection)
  assert.deepEqual(requests, [['/api/codex/models', cwd], ['/api/codex/models', cwd]])
})

test('默认模型显示在已有会话，原生设置通知不会冲掉默认值，手选后恢复原生选择', async t => {
  const source = mockTransport(t)
  const { session } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const next = () => session.projections.faceOf('modelSelection').getSnapshot().next
  const selection = { provider: 'openai', model: 'native', reasoningEffort: 'low' }
  const modelDefault = { ...selection, model: 'profile', reasoningEffort: 'high' }
  await send({ type: 'snapshot', mode: 'live', page: { data: [] }, selection, modelDefault })
  assert.deepEqual(next(), modelDefault)
  await send({ type: 'notification', notification: { method: 'thread/settings/updated',
    params: { threadId: 'thread', threadSettings: { modelProvider: 'openai', model: 'other', effort: 'low' } } } })
  assert.deepEqual(next(), modelDefault)
  await send({ type: 'model-default', selection: { reasoningEffort: 'high' } })
  assert.deepEqual(next(), { ...selection, model: 'other', reasoningEffort: 'high' })
  await send({ type: 'model-default', selection: null })
  assert.deepEqual(next(), { ...selection, model: 'other' })
})

test('速度可从历史补齐，模型快照缺少速度时保留原生回执，Profile 只覆盖对应项', async t => {
  const source = mockTransport(t)
  const { session } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const next = () => session.projections.faceOf('modelSelection').getSnapshot().next
  const selection = { provider: 'openai', model: 'native', reasoningEffort: 'low' }
  await send({ type: 'snapshot', mode: 'live', page: { data: [] }, selection })
  await send({ type: 'rollout-facts', serviceTier: 'priority' })
  assert.deepEqual(next(), { ...selection, serviceTier: 'priority' })
  await send({ type: 'model-selection', selection, modelDefault: { serviceTier: 'default' } })
  assert.deepEqual(next(), { ...selection, serviceTier: 'default' })
  await send({ type: 'notification', notification: { method: 'thread/settings/updated',
    params: { threadId: 'thread', threadSettings: { modelProvider: 'openai', model: 'native', effort: 'high', serviceTier: 'ultrafast' } } } })
  assert.deepEqual(next(), { ...selection, reasoningEffort: 'high', serviceTier: 'default' })
  await send({ type: 'model-default', selection: { reasoningEffort: 'low' } })
  assert.deepEqual(next(), { ...selection, serviceTier: 'ultrafast' })
  await send({ type: 'model-selection', selection, modelDefault: null })
  assert.deepEqual(next(), { ...selection, serviceTier: 'ultrafast' })
})

test('最近会话和草稿只保留缓存，视图重开时续读原生历史', async t => {
  const sources = []
  mockTransport(t, sources)
  const currentSource = () => sources.findLast(source => !source.closed)
  const threads = ['first', 'second', 'draft'].map(id => ({ id, cwd: '/workspace' }))
  const store = createSnapshotStore({ threads, projects: [], workspacePaths: {}, newThreadIds: [], childThreads: {} })
  const catalog = { store, loadChildren() {}, select(thread) { store.update(state => { state.selected = thread }) } }
  const services = new Map()
  const disposers = []
  t.after(() => disposers.reverse().forEach(dispose => dispose?.()))
  provideCodexControllers({
    slots: { subscribe() {} },
    provide: (key, value) => services.set(key, value),
    effect: install => disposers.push(install()),
    inject() {},
    plugin() {
      const stops = []
      const dispose = () => stops.splice(0).reverse().forEach(stop => stop())
      disposers.push(dispose)
      return { ctx: { extend: () => ({ effect: install => stops.push(install()) }) }, dispose }
    },
  }, catalog)
  const sessions = services.get('sessions')
  const main = { source: 'mainView', facets: { conversation: true } }
  const nativeTurn = turn('initial', 'completed', [ask, answer])
  const emit = async (...turns) => currentSource().onmessage({ data: JSON.stringify({ type: 'snapshot', page: { data: turns }, mode: 'live' }) })

  const first = sessions.retain('first', main)
  await Promise.resolve()
  await emit(nativeTurn)
  await currentSource().checkpoint('seen-items')
  const binding = await first.ready
  const cached = binding.eventSource.getSnapshot()
  const recent = sessions.retain('first', { source: 'recentViews' })
  const draft = sessions.retain('first', { source: 'draft', connection: false })
  const second = sessions.retain('second', main)
  first.release()
  await Promise.resolve()
  const openThreads = () => sources.filter(source => !source.closed).map(source => source.threadId)
  assert.deepEqual(openThreads(), ['second'])
  assert.strictEqual(recent.binding.eventSource.getSnapshot(), cached)

  const unopenedDraft = sessions.retain('draft', { source: 'draft', connection: false })
  await unopenedDraft.ready
  assert.deepEqual(openThreads(), ['second'])

  const side = sessions.retain('first', { source: 'sidebarChat', facets: { conversation: true } })
  assert.deepEqual(openThreads(), ['second', 'first'])
  assert.equal(currentSource().options.questions, false)
  side.release()
  assert.deepEqual(openThreads(), ['second'])

  const reopened = sessions.retain('first', main)
  second.release()
  assert.deepEqual(openThreads(), ['first'])
  assert.equal(currentSource().options.questions, true)
  assert.equal(currentSource().options.itemCursor, 'seen-items')
  assert.strictEqual(reopened.binding, binding)
  await emit(turn('while-away', 'completed', [{ ...ask, id: 'new-ask' }]), nativeTurn)
  assert.ok(binding.eventSource.getSnapshot().entries.some(({ event }) => event.data.codexTurnId === 'while-away'))

  reopened.release()
  recent.release()
  draft.release()
  unopenedDraft.release()
  assert.deepEqual(openThreads(), [])
})

test('切走会话时取消重连补页，不把已暂停的缓存重新标为实时', async t => {
  const source = mockTransport(t)
  const retention = createSnapshotStore({ connectionCount: 1 })
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' }, undefined, retention)
  await Promise.resolve()
  const emit = (data, nextCursor) => source().onmessage({ data: JSON.stringify({
    type: 'snapshot', mode: 'live', page: { data, nextCursor },
  }) })
  const initial = turn('initial', 'completed', [ask])
  await emit([initial])

  const request = Promise.withResolvers()
  const reply = Promise.withResolvers()
  globalThis.fetch = (_, { signal }) => {
    request.resolve(signal)
    return reply.promise
  }
  const refresh = emit([turn('new', 'completed', [answer])], 'gap')
  const requestSignal = await request.promise
  retention.set({})
  reply.resolve(Response.json({ data: [initial] }))
  await refresh

  assert.equal(requestSignal.aborted, true)
  assert.equal(history.session.getSnapshot().live.mode, 'disconnected')
  assert.deepEqual(history.events.getSnapshot().entries.filter(({ event }) => event.type === 'turn/start')
    .map(({ event }) => event.data.codexTurnId), ['initial'])
})

test('命令结果不会覆盖期间收到的较新计划模式与目标通知', async t => {
  const source = mockTransport(t)
  const disposers = []
  const { session } = createCodexHistory({ effect(install) { disposers.push(install()) } }, { id: 'thread' })
  t.after(() => { for (const dispose of disposers.reverse()) dispose?.() })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  await emit({ type: 'rollout-facts', planMode: 'default' })
  const { planRevision, goalRevision } = session.getSnapshot()
  await emit({ type: 'notification', notification: { method: 'thread/settings/updated', params: {
    threadId: 'thread', threadSettings: { collaborationMode: { mode: 'plan' } },
  } } })
  await emit({ type: 'notification', notification: { method: 'thread/goal/cleared', params: { threadId: 'thread' } } })
  await emit({ type: 'rollout-facts', planMode: 'default' })
  session.publishPlanMode('default', planRevision)
  session.publishGoal({ status: 'active', objective: 'old' }, goalRevision)
  assert.equal(session.getSnapshot().planMode, 'plan')
  assert.equal(session.getSnapshot().goal, null)
  session.publishPlanMode('default', session.getSnapshot().planRevision)
  assert.equal(session.getSnapshot().planMode, 'default')

  session.publishPlanMode('plan')
  await source().onopen()
  await emit({ type: 'rollout-facts', planMode: 'default' })
  assert.equal(session.getSnapshot().planMode, 'default')
})

test('实时快照恢复 GoalBar 和 Plan 模式，目标气泡随历史补齐', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const goal = { objective: '构建报告', status: 'active', createdAt: 100 }
  const snapshot = { type: 'snapshot', mode: 'live', status: { type: 'active' },
    page: { data: [turn('goal-turn', 'inProgress', [answer])] }, goal, planMode: 'plan' }
  await source().onopen()
  await emit(snapshot)
  assert.equal(session.projections.faceOf('goal').getSnapshot()?.goal.phase, 'active')
  assert.deepEqual(session.projections.faceOf('plan').getSnapshot(), { active: true, pending: false })

  await emit({ type: 'rollout-facts', goalInputs: { 'goal-turn': { objective: goal.objective, time: 99_999 } } })
  assert.equal(events.getSnapshot().entries.find(({ event }) => event.type === 'user/message')?.event.data.content[0].text,
    '/goal 构建报告')
  await source().onopen()
  session.publishGoal(null)
  await emit(snapshot)
  assert.equal(session.projections.faceOf('goal').getSnapshot(), null)
})

test('保留计划的原生条目身份和正文，供聊天及侧栏共用', async t => {
  const source = mockTransport(t)
  const { session } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const item = { type: 'plan', id: 'plan-item', text: '# 计划\n\n- 核对结果。' }
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live',
    page: { data: [turn('plan-turn', 'completed', [item, answer])] },
  }) })
  assert.equal(session.planMarkdown('plan-turn', item.id), item.text)
  assert.equal(session.planMarkdown('plan-turn', answer.id), undefined)
  assert.equal(await session.readPlanMarkdown('plan-turn', item.id), item.text)
  assert.equal(await session.readPlanMarkdown('unknown', item.id), undefined)
})

test('模型调用标题独立于聊天事件，按响应划分串行与并行，保留纯文字、取消和晚到结果', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const headers = () => session.projections.faceOf('codexModelCalls').getSnapshot().get('active')
  const details = () => session.projections.faceOf('codexCallDetails').getSnapshot()
  const command = (id, startedAtMs, completedAtMs) => ({ id, type: 'commandExecution', command: 'pwd',
    startedAtMs, completedAtMs, status: completedAtMs == null ? 'inProgress' : 'completed' })
  const first = { index: 0, messageId: 'note', reasoningTokens: 23, tools: [{ id: 'one', start: 10, end: 40 }] }
  const second = { index: 1, reasoningTokens: 0, tools: [{ id: 'two', start: 50, end: 90 }] }
  const facts = active => send({ type: 'rollout-facts', turnModelCalls: { active } })
  await facts([first, second])
  assert.equal(headers(), undefined)
  await send({ type: 'snapshot', mode: 'live', page: { data: [turn('active', 'inProgress', [ask,
    { ...answer, id: 'note' }, command('a', 20, 29), command('b', 12), command('c', 51, 54), command('d', 58, 64)])] } })
  assert.deepEqual([...headers().keys()], ['a', 'c'])
  assert.deepEqual(headers().get('a'), { number: 1, reasoningTokens: 23, mode: undefined })
  const serial = headers().get('c')
  assert.deepEqual(serial, { number: 2, reasoningTokens: 0, mode: 'serial' })
  await send({ type: 'change', turn: { id: 'active' }, items: [command('b', 12, 115), answer] })
  assert.equal(headers().get('a').mode, 'parallel')
  assert.equal(headers().get('c'), serial)
  const snapshot = events.getSnapshot()
  const previous = details()
  const usage = { uncachedInputTokens: 20, cacheReadTokens: 100, outputTokens: 6 }
  await facts([{ index: 2, messageId: answer.id, usage }])
  assert.equal(previous.get('active').length, 2)
  assert.equal(details().get('active').length, 3)
  assert.equal(details().get('active')[0], previous.get('active')[0])
  assert.equal(headers().get(answer.id).detail, details().get('active')[2])
  assert.deepEqual(headers().get(answer.id).detail.usage, usage)
  assert.equal(headers().get(answer.id).number, 3)
  assert.equal(headers().get(answer.id).reasoningTokens, undefined)
  assert.equal(headers().get('c'), serial)
  assert.equal(events.getSnapshot(), snapshot)
  assert.equal(snapshot.entries.find(({ event }) => event.type === 'tool/result'
    && event.data.message.toolCallId === 'b').event.data.meta.codexDurationMs, 103)
  await send({ type: 'rollout-facts', turnModelCalls: { active: [{ index: 3, tools: [{ id: 'cancel' }] }] },
    cancelledToolCalls: [{ id: 'cancel', turnId: 'active', name: 'exec', input: 'pwd', output: 'aborted by user' }] })
  assert.equal(headers().get('codex:cancelled:cancel').number, 4)
  await facts(null)
  assert.equal(headers(), undefined)
  assert.equal(details().size, 0)
  await facts([first, second])
  assert.equal(headers().get('a').mode, 'parallel')
  await source().onopen()
  assert.equal(headers(), undefined)
  assert.equal(details().size, 0)
})

test('本轮详情合并独立目录增量，旧轮补发不重放消息，回退和重连清除失效值', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const environments = () => session.projections.faceOf('codexTurnEnvironments').getSnapshot()
  await send({ type: 'rollout-facts', turnEnvironments: { old: { effort: 'high' }, active: { trigger: 'user' } },
    turnWorkingDirectories: { old: '/old', active: '/repo' } })
  await send({ type: 'snapshot', mode: 'live', page: { data: [turn('active', 'inProgress', [ask])] } })
  const messages = events.getSnapshot()
  const active = environments().get('active')
  await send({ type: 'rollout-facts', turnEnvironments: { old: { effort: 'low' } } })
  assert.equal(events.getSnapshot(), messages)
  assert.equal(environments().get('active'), active)
  assert.deepEqual(environments().get('old'), { effort: 'low', cwd: '/old' })
  assert.equal(session.projections.faceOf('codexStats').getSnapshot(), undefined)
  await send({ type: 'rollout-facts', turnEnvironments: { active: null }, turnWorkingDirectories: { old: null, active: null } })
  assert.equal(environments().has('active'), false)
  assert.deepEqual(environments().get('old'), { effort: 'low' })
  await source().onopen()
  assert.equal(environments().size, 0)
})

test('整轮速度按已计时的输出加权，增量替换、回退和重连与已加载的消息窗口无关', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const usage = () => session.projections.faceOf('tokenUsage').getSnapshot()
  const stats = () => session.projections.faceOf('codexStats').getSnapshot()
  await send({ type: 'snapshot', mode: 'live', page: { data: [turn('active', 'inProgress', [ask])] } })
  const messages = events.getSnapshot()
  const older = { calls: 2, durationMs: 2000, ttftMs: 500, usage: { outputTokens: 80 } }
  const active = { calls: 1, usage: { outputTokens: 20 } }
  const tokenUsage = { uncachedInputTokens: 90, cacheReadTokens: 70, cacheWriteTokens: 10, outputTokens: 100 }
  await send({ type: 'rollout-facts', tokenUsage, turnStats: { older, active, legacy: { durationMs: 3000 } } })
  assert.deepEqual(usage(), tokenUsage)
  assert.equal(stats().timedTokens / stats().timedMs * 1000, 40)
  assert.equal(stats().durationMs, 5000)
  assert.equal(stats().ttftTurns, 1)
  const completed = { ...active, durationMs: 8000, ttftMs: 1500 }
  await send({ type: 'rollout-facts', turnStats: { active: completed } })
  assert.equal(stats().calls, 3)
  assert.equal(stats().timedTokens / stats().timedMs * 1000, 10)
  assert.equal(stats().ttftMs / stats().ttftTurns, 1000)
  assert.equal(events.getSnapshot(), messages)
  await send({ type: 'rollout-facts', turnStats: { active: null, legacy: null } })
  assert.equal(stats().byTurn.size, 1)
  assert.equal(stats().timedTokens, 80)
  await source().onopen()
  assert.equal(stats(), undefined)
  assert.equal(usage(), undefined)
  await send({ type: 'rollout-facts', turnStats: { older } })
  assert.equal(stats().calls, 2)
  assert.equal(stats().durationMs, 2000)
})

test('子代理按根轮次分摊，同一摘要重发、主线程追加和重连不重复累计', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify({ type: 'rollout-facts', ...frame }) })
  const usage = () => session.projections.faceOf('tokenUsage').getSnapshot()
  const stats = () => session.projections.faceOf('codexStats').getSnapshot()
  await send({ type: 'snapshot', mode: 'live', page: { data: [turn('b', 'inProgress', [ask])] } })
  const messages = events.getSnapshot()
  const tokens = n => ({ totalTokens: 100 * n, outputTokens: 10 * n, uncachedInputTokens: 20 * n,
    cacheReadTokens: 70 * n, cacheWriteTokens: 0 })
  const row = { calls: 1, durationMs: 1000, usage: tokens(1) }
  const main = { tokenUsage: tokens(2), turnStats: { a: row, b: row }, weeklyRates: [0.1],
    turnModelCalls: { a: [{ index: 0, usage: tokens(1), weekly: [0, 1] }], b: [{ index: 0, usage: tokens(1), weekly: [0, 2] }] } }
  await send(main)
  const contextPressure = { pressureTokens: 90, contextWindow: 1000 }
  const subagentUsage = [
    { id: 'child', turnId: 'a', usage: tokens(3), weekly: 0.3, calls: 3, models: ['one'] },
    { id: 'child', turnId: 'b', usage: tokens(2), weekly: 0.2, calls: 2, models: ['two'] },
    { id: 'nested', turnId: 'b', usage: tokens(4), weekly: 0.4, calls: 4 },
  ]
  await send({ subagentUsage, contextPressure })
  await send({ subagentUsage })
  assert.deepEqual(usage(), tokens(11))
  assert.equal(stats().calls, 11)
  assert.equal(stats().timedTokens, 20)
  assert.equal(stats().durationMs, 2000)
  assert.equal(stats().agents.length, 2)
  assert.deepEqual(stats().agents[0].models, ['one', 'two'])
  assert.equal(stats().agents[0].calls, 5)
  assert.deepEqual(stats().byTurn.get('a').usage, tokens(4))
  assert.equal(stats().byTurn.get('b').weekly, 0.8)
  assert.deepEqual(session.projections.faceOf('contextPressure').getSnapshot(), contextPressure)
  assert.equal(events.getSnapshot(), messages)
  await send({ turnStats: { b: { ...row, calls: 2, usage: tokens(2) } }, tokenUsage: tokens(3),
    turnModelCalls: { b: [{ index: 1, usage: tokens(1), weekly: [0, 3] }] } })
  assert.deepEqual(usage(), tokens(12))
  assert.equal(stats().byTurn.get('b').weekly, 1.1)
  await send({ subagentUsage: [{ ...subagentUsage[0], turnId: undefined }] })
  assert.deepEqual(usage(), tokens(6))
  assert.equal(stats().byTurn.get('a').incomplete, true)
  assert.equal(stats().byTurn.get('a').weekly, undefined)
  await send({ subagentUsage: [] })
  assert.deepEqual(usage(), tokens(3))
  await send({ subagentUsage })
  await source().onopen()
  await send(main)
  assert.deepEqual(usage(), tokens(2))
  assert.equal(stats().agents, undefined)
})

test('上下文面板随增量明细更新，压缩缺少明细和重连时清空，聊天记录不重建', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  assert.equal(source().options.contextTimeline, false)
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const breakdown = () => session.projections.faceOf('contextBreakdown').getSnapshot()
  await send({ type: 'snapshot', mode: 'live', page: { data: [turn('active', 'inProgress', [ask])] } })
  const messages = events.getSnapshot()
  const contextPressure = { pressureTokens: 240, contextWindow: 1000 }
  const contextBreakdown = { systemTokens: 10, toolsTokens: 40, messageTokens: 170 }
  await send({ type: 'rollout-facts', contextPressure, contextBreakdown })
  assert.deepEqual(breakdown(), contextBreakdown)
  await send({ type: 'rollout-facts', contextBreakdown: null })
  assert.equal(breakdown(), undefined)
  assert.deepEqual(session.projections.faceOf('contextPressure').getSnapshot(), contextPressure)
  await send({ type: 'rollout-facts', contextBreakdown })
  assert.deepEqual(breakdown(), contextBreakdown)
  assert.equal(events.getSnapshot(), messages)
  await source().onopen()
  assert.equal(breakdown(), undefined)
})

test('活动轮次显示自己的权限，切换后续权限和重新连接按轮次核对', async t => {
  const source = mockTransport(t)
  const { session } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const snapshot = (id, status) => emit({ type: 'snapshot', mode: 'live',
    status: { type: status === 'inProgress' ? 'active' : 'idle' },
    page: { data: [turn(id, status, [ask])] },
  })
  const facts = (turnId, permission) => emit({ type: 'rollout-facts', turnPermission: { turnId, permission } })
  const work = { profileId: ':workspace', source: 'saved' }
  const readOnly = { profileId: ':read-only', source: 'saved' }
  const current = () => session.getSnapshot().live.turnPermission
  const selected = () => session.projections.faceOf('permissions').getSnapshot().permission
  const todos = () => session.projections.faceOf('todos').getSnapshot()
  await snapshot('first', 'inProgress')
  assert.equal(session.getSnapshot().running, true)
  assert.equal(current(), undefined)
  await facts('first', work)
  assert.deepEqual(current(), work)
  const plan = [{ content: '核对回归', status: 'in_progress' }]
  await emit({ type: 'rollout-facts', todos: plan })
  await emit({ type: 'rollout-facts', contextPressure: { pressureTokens: 20, contextWindow: 100 } })
  assert.deepEqual(current(), work)
  assert.deepEqual(todos(), plan)
  await emit({ type: 'rollout-facts', todos: null, turnPermission: null })
  assert.equal(current(), undefined)
  assert.equal(todos(), undefined)
  await facts('first', work)
  session.publishPermission(readOnly)
  assert.deepEqual(selected(), readOnly)
  assert.deepEqual(current(), work)

  await source().onopen()
  await snapshot('first', 'inProgress')
  assert.equal(current(), undefined)
  await facts('first', work)
  assert.deepEqual(current(), work)

  await snapshot('second', 'inProgress')
  assert.equal(current(), undefined)
  await facts('first', work)
  assert.equal(current(), undefined)
  await facts('second', readOnly)
  assert.deepEqual(current(), readOnly)
  await snapshot('second', 'completed')
  assert.equal(current(), undefined)
})

test('重连读取的权限缓存只填补缺失状态，不覆盖较新的原生权限', async t => {
  mockTransport(t)
  const owner = new AbortController()
  const catalog = createSnapshotStore({ selected: { id: 'thread' } })
  const generation = createSnapshotStore(0)
  const cached = { profileId: ':read-only', source: 'saved' }
  const native = { profileId: ':workspace', source: 'saved' }
  const projection = createSnapshotStore({ permission: native })
  const session = { projections: { faceOf: () => projection }, publishPermission: permission => projection.set({ permission }) }
  const remote = {}
  const cleanups = []
  const ctx = {
    locale: { bind: () => key => key, register: () => () => {} },
    slots: { entries: () => [], inject() {} },
    on: () => () => {},
    effect(callback) { cleanups.push(callback()) },
    inject(keys, callback) {
      if (!keys.includes('remote.permissionPresets')) return
      callback({ ...this, connection: { generation }, get: () => remote, sessions: { binding: () => ({ session }) } })
    },
  }
  globalThis.fetch = async () => Response.json({ profiles: [], permission: cached })
  t.after(() => { owner.abort(); for (const stop of cleanups.reverse()) stop?.() })
  installPermissions(ctx, catalog, owner.signal)
  await new Promise(setImmediate)
  assert.deepEqual(projection.getSnapshot().permission, native)
  projection.set({ permission: undefined })
  generation.set(1)
  await new Promise(setImmediate)
  assert.deepEqual(projection.getSnapshot().permission, cached)
})

test('草稿权限按当前工作目录读取，选择后只写入编辑器草稿', async t => {
  mockTransport(t)
  const owner = new AbortController()
  const id = 'draft-local'
  const catalog = createSnapshotStore({ selected: { id, cwd: '/first', localDraft: true } })
  const list = createSnapshotStore({ byId: {} })
  const generation = createSnapshotStore(0)
  const permissionDraft = { ...createSnapshotStore(undefined), clear() {} }
  const projection = createSnapshotStore({ permission: undefined })
  const session = {
    permissionDraft,
    getSnapshot: () => ({ openState: 'open', localDraft: true, live: { status: { type: 'idle' } } }),
    projections: { faceOf: () => projection },
    publishPermission: permission => projection.set({ permission }),
  }
  const calls = []
  globalThis.fetch = async (url, { method }) => {
    calls.push([method, Object.fromEntries(url.searchParams)])
    return Response.json(method ? { permission: { profileId: ':read-only', source: 'runtime' } }
      : { profiles: [{ id: ':read-only' }] })
  }
  const slot = { locale: 'permission.access', inject: () => ({ hooks: {} }), component: () => null }
  const remote = {}
  const cleanups = []
  const ctx = {
    locale: { bind: () => key => key, register: () => () => {} },
    slots: { entries: name => name === 'conversation.input.permission' ? [slot] : [], inject() {} },
    on: () => () => {},
    effect(callback) { cleanups.push(callback()) },
    inject(_keys, callback) { callback(this) },
    connection: { generation },
    get: () => remote,
    sessions: { binding: () => ({ session }), list },
  }
  t.after(() => { owner.abort(); for (const stop of cleanups.reverse()) stop?.() })
  installPermissions(ctx, catalog, owner.signal)
  await new Promise(setImmediate)
  assert.equal(await slot.inject(id).select('read-only'), true)
  assert.equal(permissionDraft.getSnapshot(), ':read-only')
  assert.equal(projection.getSnapshot().permission, undefined)
  list.set({ byId: { [id]: { cwd: '/second' } } })
  await new Promise(setImmediate)
  assert.deepEqual(calls, [[undefined, { cwd: '/first' }], [undefined, { cwd: '/second' }]])
})

test('运行中有正文且下轮权限有变化时才提示插话范围', async t => {
  mockTransport(t)
  const owner = new AbortController()
  const catalog = createSnapshotStore({ selected: { id: 'thread' } })
  const generation = createSnapshotStore(0)
  const draft = { ...createSnapshotStore(undefined), clear() {} }
  const work = { profileId: ':workspace', sandbox: 'workspace-write', approvalPolicy: 'on-request', source: 'saved' }
  const state = { openState: 'open', running: true, live: { status: { type: 'active' }, turnPermission: work } }
  const input = { phase: 'plain', draft: '' }
  const unchanged = { permission: { ...work, sandbox: 'workspaceWrite', source: 'runtime' } }
  const projection = createSnapshotStore(unchanged)
  const session = { permissionDraft: draft, getSnapshot: () => state, projections: { faceOf: () => projection },
    publishPermission: permission => projection.set({ permission }) }
  const calls = []
  const readOnly = { profileId: ':read-only', source: 'runtime' }
  globalThis.fetch = async (url, request) => {
    if (!request.method) return Response.json({ profiles: [{ id: ':read-only' }] })
    calls.push([url.pathname, JSON.parse(request.body)])
    return Response.json({ permission: readOnly })
  }
  const Native = () => null
  const slot = { locale: 'permission.access', component: Native, inject: () => ({ hooks: {} }) }
  const cleanups = []
  const remote = {}
  let labels
  const ctx = {
    locale: {
      bind: () => (key, args = {}) => (labels?.[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => args[name]),
      register(_, copy) { labels = copy.zh },
    },
    slots: { entries: name => name === 'conversation.input.permission' ? [slot] : [], inject() {} },
    on: () => () => {},
    effect(callback) { cleanups.push(callback()) },
    inject(_keys, callback) { callback(this) },
    connection: { generation }, get: () => remote, sessions: { binding: id => id === 'thread' ? { session } : undefined },
  }
  t.after(() => { owner.abort(); for (const stop of cleanups.reverse()) stop?.() })
  installPermissions(ctx, catalog, owner.signal)
  await new Promise(setImmediate)

  const provided = slot.inject('thread')
  const render = () => slot.component({ ...provided, useProjection: () => projection.getSnapshot(), useSession: use => use(state),
    useInput: use => use(input), usePermissionDraft: use => use(draft.getSnapshot()),
    usePermissionCatalog: use => use(provided.hooks.permissionCatalog.getSnapshot()), t: key => key })
  const hint = () => render().children.find(child => child?.children?.includes('新权限从下一轮生效，插话沿用本轮权限'))
  const native = render().children.find(child => child?.type === Native)
  assert.equal(native?.props.t('mode', { name: '仅可查看' }), '下轮权限 · 仅可查看')

  assert.equal(hint(), undefined)
  input.draft = '补充要求'
  assert.equal(hint(), undefined)
  assert.equal(await provided.select('read-only'), true)
  assert.deepEqual(calls, [['/api/codex/permission-action', { action: 'select', threadId: 'thread', profileId: ':read-only' }]])
  assert.deepEqual(projection.getSnapshot().permission, readOnly)
  assert.equal(hint()?.props.title, '本轮权限 · 工作区内修改 · 沙箱：工作区内修改 · 审批：按需')
  input.draft = ' \n '
  assert.equal(hint(), undefined)
  input.draft = '补充要求'
  input.phase = 'sending'
  assert.equal(hint(), undefined)
  input.phase = 'plain'
  projection.set(unchanged)
  assert.equal(hint(), undefined)
  projection.set({ permission: readOnly })
  state.live.turnPermission = undefined
  assert.equal(hint(), undefined)
  state.live.turnPermission = work
  state.running = false
  assert.equal(hint(), undefined)
})

test('打开已有会话保留排序，真实会话活动可以在首屏加载期间推进', async t => {
  const sources = []
  mockTransport(t, sources)
  const active = { type: 'active', activeFlags: [] }
  const waiting = { type: 'active', activeFlags: ['waitingOnApproval'] }
  const threads = ['a', 'b', 'c', 'd', 'e'].map((id, index) => ({ id, cwd: '/workspace', status: active,
    updatedAt: 105 - index, preview: '已有对话' }))
  const target = threads.at(-1)
  const snapshot = () => Response.json({ projects: [], threads, workspacePaths: {}, complete: true })
  globalThis.fetch = async url => url.pathname.endsWith('/catalog') ? snapshot() : Response.json({ threads: [], workspacePaths: {} })
  const owner = new AbortController()
  t.after(() => owner.abort())
  const catalog = createHistoryCatalog(owner.signal)
  const emit = (source, frame) => source.onmessage({ data: JSON.stringify(frame) })
  const ranked = () => Object.values(projectCatalog(catalog.store.getSnapshot()).sessions.byId)
    .sort((a, b) => b.updatedAt - a.updatedAt).map(row => row.id)
  const updatedAt = id => projectCatalog(catalog.store.getSnapshot()).sessions.byId[id].updatedAt
  await emit(sources[0], { type: 'activity', entries: [['a', 80_000]] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(ranked(), ['a', 'b', 'c', 'd', 'e'])

  let releaseHistory
  t.after(() => releaseHistory?.())
  catalog.select(target, true)
  createCodexHistory({ effect(install) { releaseHistory = install() } }, target, catalog)
  await new Promise(resolve => queueMicrotask(resolve))
  await emit(sources[1], { type: 'snapshot', page: { data: [turn('existing', 'inProgress', [ask, answer])] },
    status: active, mode: 'history', threadSummary: { ...target, name: '首屏补齐的标题', updatedAt: 110 } })
  assert.equal(catalog.store.getSnapshot().threads.find(thread => thread.id === target.id).name, '首屏补齐的标题')
  assert.deepEqual(ranked(), ['a', 'b', 'c', 'd', 'e'])

  await emit(sources[0], { type: 'activity', entries: [['d', 110_300]] })
  assert.deepEqual(ranked(), ['d', 'a', 'b', 'c', 'e'])
  const approval = { type: 'notification', notification: { method: 'thread/status/changed',
    params: { threadId: target.id, status: waiting } }, thread: { ...target, status: waiting, updatedAt: 110 }, activityAt: 111_000 }
  await emit(sources[0], approval)
  assert.deepEqual(ranked(), ['e', 'd', 'a', 'b', 'c'])
  await emit(sources[0], { ...approval, activityAt: 113_000 })
  await emit(sources[0], { type: 'activity', entries: [[target.id, 110_900]] })
  await emit(sources[1], { type: 'snapshot', page: { data: [] }, status: waiting,
    mode: 'history', replace: true, threadSummary: { ...target, updatedAt: 114 } })
  assert.equal(updatedAt(target.id), 111_000)
  await emit(sources[1], { type: 'change', turn: turn('existing', 'inProgress', []),
    items: [{ ...answer, id: 'new-reply' }], activityAt: 115_000 })
  assert.equal(updatedAt(target.id), 115_000)
})

test('网页分叉、CLI 增量和重连补齐共用手动顺序', async t => {
  const currentSource = mockTransport(t)
  const now = Math.floor(Date.now() / 1000)
  const openedAt = now * 1000 + 500
  t.mock.method(Date, 'now', () => openedAt)
  function threadIdAt(offset) {
    const time = (openedAt + offset).toString(16).padStart(12, '0')
    return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000001`
  }
  const source = { id: 'source', cwd: '/workspace', createdAt: now - 600, updatedAt: now - 60, preview: 'Existing' }
  const legacy = { ...source, id: threadIdAt(-1), createdAt: now, updatedAt: now + 10 }
  const fork = { ...source, id: 'fork' }
  let indexed = [source, { ...source, id: 'another' }]
  globalThis.fetch = async (url, { body } = {}) => {
    if (url.pathname.endsWith('/catalog')) {
      const complete = url.searchParams.has('complete')
      return Response.json({ projects: [], threads: complete ? [...indexed, legacy] : indexed, workspacePaths: {}, complete })
    }
    if (url.pathname.endsWith('/archived')) return Response.json({ threads: [], workspacePaths: {} })
    assert.equal(url.pathname, '/api/codex/thread-action')
    assert.deepEqual(JSON.parse(body), { action: 'fork', threadId: source.id })
    return Response.json({ thread: fork, workspacePaths: {} })
  }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const catalog = createHistoryCatalog(controller.signal)
  const emit = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const manualOrder = createSnapshotStore({
    orderBy: 'manual',
    sessionOrderByAccount: {
      'directory:/workspace': ['another', 'source'],
      '__flat_session_order__': ['source', 'unrelated', 'another'],
      'directory:/other': ['unrelated'],
    },
  })
  const storeInstance = { ...manualOrder, actions: {
    syncSessionOrders: orders => manualOrder.update(state => Object.assign(state.sessionOrderByAccount, orders)),
  } }
  const services = new Map()
  const ctx = {
    slots: { entriesOfSlot: () => [{ store: { create: () => storeInstance } }], subscribe() {} },
    provide: (key, value) => services.set(key, value),
    effect: install => install(),
    inject() {},
  }
  provideCodexControllers(ctx, catalog)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  assert.ok(services.get('sessions').list.getSnapshot().byId[legacy.id])

  function assertOrder(leading) {
    assert.deepEqual(manualOrder.getSnapshot().sessionOrderByAccount, {
      'directory:/workspace': [...leading, 'another', 'source'],
      '__flat_session_order__': [...leading, 'source', 'unrelated', 'another'],
      'directory:/other': ['unrelated'],
    })
  }
  assertOrder([])
  const gap = { ...source, id: threadIdAt(1), createdAt: now, updatedAt: now }
  indexed = [...indexed, gap]
  emit({ type: 'catalog-ready' })
  await settle()
  assertOrder([gap.id])

  await services.get('sessions').fork({ sessionId: source.id,
    onCreated: () => assertOrder(['fork', gap.id]) })

  const cliDraft = { ...source, id: threadIdAt(2), source: 'cli', blank: true, status: { type: 'idle' },
    preview: '', createdAt: now, updatedAt: now }
  emit({ type: 'thread', id: cliDraft.id, thread: cliDraft })
  assertOrder(['fork', gap.id])
  emit({ type: 'notification', notification: { method: 'thread/status/changed',
    params: { threadId: cliDraft.id, status: { type: 'active', activeFlags: [] } } } })
  assertOrder([cliDraft.id, 'fork', gap.id])
  const cli = { ...cliDraft, blank: false, preview: 'CLI first message' }
  emit({ type: 'notification', notification: { method: 'thread/status/changed',
    params: { threadId: cli.id, status: cli.status } }, thread: cli })
  assertOrder([cli.id, 'fork', gap.id])

  const missed = { ...cli, id: 'missed', createdAt: now + 2 }
  indexed = [...indexed, fork, cli, missed, { ...legacy, id: 'backfill' }]
  emit({ type: 'catalog-ready' })
  await settle()
  assert.ok(services.get('sessions').list.getSnapshot().byId.backfill)
  assertOrder(['missed', cli.id, 'fork', gap.id])
  emit({ type: 'thread', id: cli.id, thread: { ...cli, updatedAt: now + 20 } })
  assertOrder(['missed', cli.id, 'fork', gap.id])

  manualOrder.update(state => { state.orderBy = 'updated' })
  fork.id = 'recent-fork'
  await services.get('sessions').fork({ sessionId: source.id })
  assertOrder(['missed', cli.id, 'fork', gap.id])
})

test('原生队列保留条目身份，活跃轮次来自 Codex 历史头部', async t => {
  const active = { type: 'active', activeFlags: [] }
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  await emit({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask])] }, mode: 'history', status: active })
  await emit({ type: 'queue', submissions: [{ id: 'codex-q', clientUserMessageId: 'pending-input',
    input: [{ type: 'text', text: 'queued text' }] }] })
  assert.equal(history.activeTurnId(), 'current')
  assert.equal(history.session.getSnapshot().running, true)
  assert.deepEqual(history.session.projections.faceOf('inbox').getSnapshot(), {
    'next-turn': [{ id: 'codex-q', role: 'user', source: { kind: 'user', rpcId: 'pending-input' },
      content: [{ type: 'text', text: 'queued text' }] }], 'next-step': [],
  })
  await emit({ type: 'change', turn: { id: 'current', status: 'interrupted' }, items: [] })
  assert.equal(history.activeTurnId(), undefined)
  assert.equal(history.session.getSnapshot().running, false)
})

test('局域网 HTTP 下空闲会话提交后立即回显，队列确认与历史推送之间气泡持续可见', async t => {
  const source = mockTransport(t)
  mockInsecureWebCrypto(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'thread' })
  const input = createSessionInput(ctx, 'thread', history, { getSnapshot: () => undefined, clear() {} })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const reply = Promise.withResolvers()
  globalThis.fetch = () => reply.promise
  await emit({ type: 'snapshot', page: { data: [] }, mode: 'live', status: { type: 'idle' } })
  const content = [{ type: 'text', text: '在回答之前显示' }]
  const accepted = t.mock.fn()
  const retired = t.mock.fn()
  const { requestId } = input.beginSubmission({ mode: 'queue', text: content[0].text, attachments: [],
    onAccept: accepted, onRetire: retired })
  const echoes = () => history.session.getSnapshot().pendingSubmissions.map(({ requestId, placement, text }) =>
    [requestId, placement, text])
  const echo = [[requestId, 'transcript', content[0].text]]
  assert.deepEqual(echoes(), echo)
  const sending = input.prompt(content, 'queue', undefined, requestId)
  const queued = { id: 'queued', clientUserMessageId: requestId, input: content }
  await emit({ type: 'queue', submissions: [queued] })
  assert.equal(accepted.mock.callCount(), 1)
  assert.deepEqual(echoes(), echo)

  reply.resolve(Response.json({ queuedSubmission: queued }))
  assert.equal((await sending).ok, true)
  await emit({ type: 'queue', submissions: [] })
  assert.deepEqual(echoes(), echo)
  assert.equal(retired.mock.callCount(), 0)

  await emit({ type: 'change', turn: { id: 'current', status: 'inProgress' },
    items: [{ type: 'userMessage', id: 'sent', clientId: requestId, content }] })
  assert.deepEqual(echoes(), [])
  assert.equal(accepted.mock.callCount(), 1)
  assert.equal(retired.mock.callCount(), 1)
  assert.deepEqual(history.events.getSnapshot().entries.filter(({ event }) => event.type === 'user/message')
    .map(({ event }) => [event.data.source.rpcId, event.data.content]), [[requestId, content]])

  // 另一个客户端已启动轮次，但本页还没有收到活动状态。确认为真正等待的队首要交给队列。
  const waiting = input.beginSubmission({ mode: 'queue', text: content[0].text, attachments: [] })
  const queuedForLater = { ...queued, id: 'waiting', clientUserMessageId: waiting.requestId }
  const waitingReply = Promise.withResolvers()
  globalThis.fetch = () => waitingReply.promise
  const waitingSend = input.prompt(content, 'queue', undefined, waiting.requestId)
  await emit({ type: 'queue', submissions: [queuedForLater] })
  assert.equal(echoes()[0]?.[1], 'transcript')
  waitingReply.resolve(Response.json({ queuedSubmission: queuedForLater, queuedForLater: true }))
  assert.equal((await waitingSend).ok, true)
  assert.deepEqual(echoes(), [])
  assert.equal(history.session.projections.faceOf('inbox').getSnapshot()['next-turn'][0]?.id, queuedForLater.id)
})

test('空轮次中断只撤下已接纳的对应提交，迟到的回执也能核对已结束的轮次', async t => {
  const source = mockTransport(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'thread' })
  const input = createSessionInput(ctx, 'thread', history, { getSnapshot: () => undefined, clear() {} })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const pending = () => history.session.getSnapshot().pendingSubmissions.map(item => item.requestId)
  const status = { type: 'idle' }
  const previous = turn('previous', 'interrupted', [])
  await emit({ type: 'snapshot', page: { data: [previous] }, mode: 'live', status })
  const response = Promise.withResolvers()
  globalThis.fetch = () => response.promise
  const onRetire = t.mock.fn()
  const { requestId } = input.beginSubmission({ mode: 'queue', text: '继续', attachments: [], onRetire })
  const content = [{ type: 'text', text: '继续' }]
  const sending = input.prompt(content, 'queue', undefined, requestId)
  const queued = { id: 'queued', clientUserMessageId: requestId, input: content }
  await emit({ type: 'queue', submissions: [queued] })
  await emit({ type: 'change', turn: turn('other', 'interrupted', []) })
  await emit({ type: 'queue', submissions: [] })
  assert.deepEqual(pending(), [requestId])
  response.resolve(Response.json({ queuedSubmission: queued, turn: { id: 'ours' } }))
  assert.equal((await sending).ok, true)
  assert.deepEqual(pending(), [requestId])
  const unsent = input.beginSubmission({ mode: 'queue', text: '继续', attachments: [] })
  await emit({ type: 'change', turn: turn('ours', 'interrupted', []) })
  assert.deepEqual(pending(), [unsent.requestId])
  assert.equal(onRetire.mock.callCount(), 1)

  const reply = Promise.withResolvers()
  globalThis.fetch = () => reply.promise
  const next = input.prompt(content, 'queue', undefined, unsent.requestId)
  await emit({ type: 'change', turn: turn('late', 'interrupted', []) })
  await emit({ type: 'change', turn: turn('later', 'completed', [ask, answer]) })
  assert.deepEqual(pending(), [unsent.requestId])
  reply.resolve(Response.json({ queuedSubmission: { id: 'auto', clientUserMessageId: unsent.requestId } }))
  assert.equal((await next).ok, true)
  assert.deepEqual(pending(), [])
})

test('已接纳的插话随目标轮中断撤下，回落待发的消息交由原生队列保留', async t => {
  const source = mockTransport(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'thread' })
  const input = createSessionInput(ctx, 'thread', history, { getSnapshot: () => undefined, clear() {} })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const status = { type: 'active', activeFlags: [] }
  const current = turn('current', 'inProgress', [ask])
  await emit({ type: 'snapshot', page: { data: [current] }, mode: 'live', status })
  const content = [{ type: 'text', text: '补充' }]
  async function submit(result) {
    globalThis.fetch = () => Response.json(result)
    const { requestId } = input.beginSubmission({ mode: 'steer', text: '补充', attachments: [] })
    assert.equal((await input.prompt(content, 'steer', undefined, requestId)).ok, true)
    return requestId
  }
  await submit({ turnId: current.id })
  const waiting = await submit({ queuedForLater: true })
  await emit({ type: 'snapshot', page: { data: [{ ...current, status: 'interrupted' }] }, mode: 'live', status: { type: 'idle' } })
  assert.deepEqual(history.session.getSnapshot().pendingSubmissions.map(item => item.requestId), [waiting])
  await emit({ type: 'queue', submissions: [{ id: 'kept', clientUserMessageId: waiting, input: content }] })
  assert.deepEqual(history.session.getSnapshot().pendingSubmissions, [])
  assert.equal(history.session.projections.faceOf('inbox').getSnapshot()['next-turn'][0].id, 'kept')
})

test('Codex 完整回复只在显示时嵌入本地音频，原始文本和其他来源保持不变', t => {
  const assistant = { options: { key: 'assistant-step' }, inject: () => ({}), component: () => null }
  let fence
  const ctx = {
    effect: start => t.after(start()), on: () => () => {},
    locale: { register: () => () => {}, bind: () => key => key },
    slots: {
      entries: name => name === 'conversation.chat.node' ? [assistant] : [],
      inject: (_, install) => install(),
      register(options, component) {
        if (options.name === 'conversation.chat.markdown.fence') fence = { ...options, component }
      },
    },
  }
  installInlineAudio(ctx, id => id === 'codex:one')
  const original = [
    '![分镜](/repo/分镜.png)', '试听', '![播放第四次拟音](第四次.wav)',
    '[WAV](第四次.wav) · [MP3](第四次.mp3)', '![](<demo 2.MP3>)',
    '', '![试听](/repo 1/音频 文件.flac)', '', '![短片](file:///repo%201/clip.m4a "说明")',
  ].join('\r\n')
  const turns = [{ id: 'turn', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: original }] }]
  const textOf = options => projectCodexTurns(turns, options)
    .find(({ event }) => event.type === 'assistant/message').event.data.message.content[0].text
  const text = textOf({ turnWorkingDirectories: { turn: '/repo 1' } })
  const display = (value, status = 'settled', sessionId = 'codex:one') => {
    const node = { data: { status, blocks: [{ kind: 'text', text: value }] } }
    const rendered = assistant.component({ node, sessionId })
    assert.equal(node.data.blocks[0].text, value)
    return rendered.props.node.data.blocks[0].text
  }
  assert.equal(display(text, 'running'), text)
  assert.equal(display(text, 'settled', 'dsh'), text)
  assert.equal(textOf({ forExport: true }), original)
  const markdown = display(text)
  assert.ok(markdown.startsWith('![分镜](/repo/分镜.png)\r\n试听\r\n'))
  assert.ok(markdown.includes('[WAV](/repo%201/第四次.wav) · [MP3](/repo%201/第四次.mp3)'))
  const players = [...markdown.matchAll(/^```(\S+)(?: (.*))?\n([\s\S]*?)\n```$/gm)].map(([, lang, meta, code]) => {
    assert.equal(lang, fence.key)
    const props = { lang, code, meta, sessionId: 'codex:one', children: 'code', t: key => key }
    assert.equal(fence.component({ ...props, sessionId: 'dsh' }), 'code')
    let element = fence.component(props)
    while (typeof element.type === 'function') element = element.type(element.props)
    assert.equal(element.type, 'audio')
    assert.equal(element.props.controls, true)
    assert.equal(element.props.preload, 'none')
    assert.ok(!element.props.autoPlay)
    return [element.props['aria-label'], new URL(element.props.src, 'http://localhost').searchParams.get('path')]
  })
  assert.deepEqual(players, [
    ['播放第四次拟音', '/repo 1/第四次.wav'], ['demo 2.MP3', '/repo 1/demo 2.MP3'],
    ['试听', '/repo 1/音频 文件.flac'], ['短片', '/repo 1/clip.m4a'],
  ])
  const untouched = [
    '![在线](https://example.test/sound.wav)', '![](//server/share/test.wav)', '![图片](/a.wav.png)',
    '![坏路径](/a%FF.mp3)', '行内 ![试听](/sample.wav)', '[![](/sample.wav)](/file)',
    '\\![示例](/test.wav)', '`![行内](/test.wav)`', '```md\n![代码](/test.wav)\n```',
    '    ![缩进](/test.wav)', '<!--\n![注释](/test.wav)\n-->',
    '```\n![示例](/repo 1/clip.ogg)\n```', '![外部](https://example.test/a clip.opus)',
  ].join('\n\n')
  assert.equal(display(untouched), untouched)
})

test('回执替换临时缩略图并释放草稿后，大图保留选中的图片直到手动关闭', async t => {
  const native = () => null
  const slot = { component: native }
  let overlay
  const ctx = {
    fileDrag: { actions: {} }, locale: { bind: () => key => key },
    effect: start => t.after(start()), on: () => () => {}, inject: (_, install) => install(ctx),
    slots: {
      entries: name => name === 'conversation.chat.user.images' ? [slot] : [],
      inject: (_, install) => install(),
      register(options, component) {
        const { hooks, close } = options.inject()
        overlay = () => component({ ...props, close, useSubmissionImage: read => read(hooks.submissionImage.getSnapshot()) })
      },
    },
  }
  const url = URL.createObjectURL(new Blob(['second'], { type: 'image/png' }))
  t.after(() => URL.revokeObjectURL(url))
  const props = { sessionId: 'codex', t: key => key, useContextMenu: () => ({ getTriggerProps: target => target.value }),
    images: [{ preview: { url: 'data:image/png;base64,AA==' } }, { preview: { url, name: 'second.png' } }] }
  installSubmissionPreview(ctx, id => id === 'codex')
  assert.equal(slot.component({ ...props, sessionId: 'dsh' }).type, native)

  // 经过构建补丁后的原生图库和缩略图按钮，确认点击由页面接手。
  const render = element => element.type(element.props)
  const gallery = render(render(slot.component(props)))
  const button = index => render(gallery.props.children[index]).props.children[0]
  const cancelled = button(1).props.onClick()
  overlay().props.onClose()
  await cancelled
  assert.equal(overlay(), null, '异步读取完成后不能重新打开已关闭的大图')

  const opening = button(1).props.onClick()
  assert.equal(slot.component({ ...props, images: [{ attachment: { attachmentId: 'history' } }] }).type, native)
  URL.revokeObjectURL(url)
  await opening
  const dialog = overlay()
  assert.equal(dialog.type, 'lightbox')
  assert.equal(dialog.props.alt, 'second.png')
  assert.equal(dialog.props.contextMenuProps.url, dialog.props.src)
  assert.equal(await resolveObjectURL(dialog.props.src).text(), 'second')
  dialog.props.onClose()
  assert.equal(overlay(), null)
  assert.equal(resolveObjectURL(dialog.props.src), undefined)

  await button(0).props.onClick()
  assert.equal(overlay().props.src, props.images[0].preview.url)
  overlay().props.onClose()
  assert.equal(overlay(), null)
})

test('编辑重发跨越原生回退保留改稿和附件，只由同一次提交接手', async t => {
  const source = mockTransport(t)
  mockInsecureWebCrypto(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'thread' })
  const input = createSessionInput(ctx, 'thread', history, { getSnapshot: () => undefined, clear() {} })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const file = { attachmentId: 'sha256:' + 'b'.repeat(64), name: '消息.txt', bytes: 5 }
  const content = [...ask.content, fileAttachmentInput(file, '/stored/消息.txt')]
  const snapshot = data => emit({ type: 'snapshot', replace: true, page: { data }, mode: 'live', status: { type: 'idle' } })
  await snapshot([turn('old', 'completed', [{ ...ask, content }, answer])])
  const original = history.events.getSnapshot().entries.find(({ event }) => event.type === 'user/message').event
  const edit = { key: 'original', data: original.data }
  const text = '/plan 按原文重发'
  const onAccept = t.mock.fn()
  const { requestId } = input.beginSubmission({ edit, text, onAccept })
  const pending = () => history.session.getSnapshot().pendingSubmissions
  const echo = pending()[0]
  assert.equal(echo.text, text)
  assert.equal(echo.editKey, edit.key)
  assert.equal(echo.placement, 'transcript')
  assert.equal(echo.attachments[0].value.name, file.name)
  await snapshot([])
  assert.deepEqual(pending(), [echo])
  const sent = { ...ask, content: [{ type: 'text', text }] }
  await emit({ type: 'change', turn: { id: 'new', status: 'inProgress' }, items: [{ ...sent, clientId: 'other' }] })
  assert.deepEqual(pending(), [echo])
  await emit({ type: 'change', turn: { id: 'new' }, items: [{ ...sent, id: 'resent', clientId: requestId }] })
  assert.deepEqual(pending(), [])
  assert.equal(onAccept.mock.callCount(), 1)

  const rejected = input.beginSubmission({ edit, text: '/goal 保留草稿', onAccept })
  assert.equal(pending()[0].text, '/goal 保留草稿')
  rejected.abandon()
  assert.deepEqual(pending(), [])
  assert.equal(onAccept.mock.callCount(), 1)

  const stopped = input.beginSubmission({ edit, text, onAccept })
  await snapshot([turn('edited', 'interrupted', [])])
  stopped.confirm({ turn: { id: 'edited' } })
  assert.deepEqual(pending(), [])
  assert.equal(onAccept.mock.callCount(), 2)
})

function mockDraftPage(t) {
  const source = mockTransport(t)
  const storage = new Map()
  const sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }
  const main = { source: 'mainView', facets: { conversation: true } }
  let view
  let sessions
  let store
  const uiWorkspace = { openSession(id) {
    const next = sessions.retain(id, main)
    view?.release()
    view = next
  } }

  function reload() {
    view?.release()
    view = undefined
    globalThis.window = Object.assign(new EventTarget(), { sessionStorage })
    store = createSnapshotStore({ threads: [], projects: [], workspacePaths: {}, newThreadIds: [], childThreads: {} })
    const catalog = { store, loadChildren() {}, select(thread) { store.update(state => { state.selected = thread }) },
      acceptThread(thread) { store.update(state => { state.threads = [thread] }) } }
    const services = new Map()
    const ctx = { slots: { subscribe() {} }, provide: (key, value) => services.set(key, value), effect: install => t.after(install()),
      inject(services, install) { install({ ...ctx, uiWorkspace }) },
      plugin() {
        const stops = []
        return { ctx: { extend: () => ({ effect: install => stops.push(install()) }) },
          dispose: () => stops.splice(0).reverse().forEach(stop => stop?.()) }
      } }
    provideCodexControllers(ctx, catalog)
    sessions = services.get('sessions')
    return sessions
  }

  t.after(() => view?.release())
  return { source, reload, openSession: uiWorkspace.openSession, view: () => view,
    useCodexHistory: select => select(store.getSnapshot()) }
}

test('网页占位草稿只在新建时记录时间，复用和刷新保持原时间', async t => {
  const page = mockDraftPage(t)
  const sessions = page.reload()
  const created = 1_800_000_000_321
  const now = t.mock.method(Date, 'now', () => created)
  const id = await sessions.create({ cwd: '/repo' })
  assert.equal(sessions.list.getSnapshot().byId[id].updatedAt, created)
  now.mock.mockImplementation(() => created + 5000)
  assert.equal(await sessions.create({ cwd: '/repo' }), id)
  assert.equal(page.reload().list.getSnapshot().byId[id].updatedAt, created)
})

test('Codex MCP 在网页草稿中使用全局配置，原生会话可读取自己的连接状态', async t => {
  const page = mockDraftPage(t)
  const sessions = page.reload()
  let settings
  installCodexMcpSettings({
    effect() {}, locale: { bind: () => key => key },
    slots: {
      inject: (_name, register) => register(),
      register({ name }, component) { if (name === 'settings.section') settings = component },
    },
  })
  const threadId = () => settings({ useCodexHistory: page.useCodexHistory }).props.threadId
  assert.equal(threadId(), undefined)
  const cwd = '/workspace'
  page.openSession(await sessions.create({ cwd }))
  assert.equal(threadId(), undefined)

  const native = { id: '01984de2-8f74-7c91-a3b2-5c5e937cf318', cwd, status: { type: 'idle' } }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ thread: native }))
  assert.equal((await page.view().binding.session.prompt([{ type: 'text', text: '首条消息' }], 'queue')).ok, true)
  t.mock.timers.tick(0)
  assert.equal(threadId(), native.id)
})

test('局域网 HTTP 下新建会话，首发回执丢失后刷新仍能沿用提交身份', async t => {
  const page = mockDraftPage(t)
  mockInsecureWebCrypto(t)
  const sessions = page.reload()
  const native = { id: 'native', cwd: '/workspace', status: { type: 'idle' } }
  const createFetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('新建空会话无需 Host 请求') })
  const id = await sessions.create({ cwd: native.cwd })
  assert.match(id, /^web-new-/)
  assert.equal(createFetch.mock.callCount(), 0)
  assert.notEqual(await sessions.create({ cwd: '/different-workspace' }), id)
  assert.equal(await sessions.create({ cwd: native.cwd }), id)
  page.openSession(id)
  const content = [{ type: 'text', text: '这是新会话的首条消息' }]
  const submitted = []
  globalThis.fetch = async (url, request) => {
    if (url.pathname !== '/api/codex/conversation-action') return Response.json({})
    submitted.push(JSON.parse(request.body))
    throw new TypeError('首发 HTTP 回执丢失')
  }
  assert.equal((await page.view().binding.session.prompt(content, 'queue')).ok, false)

  assert.equal(await page.reload().create({ cwd: native.cwd }), id)
  page.openSession(id)
  const draft = page.view().binding.session
  const reply = Promise.withResolvers()
  globalThis.fetch = (url, request) => {
    if (url.pathname !== '/api/codex/conversation-action') return Response.json({})
    submitted.push(JSON.parse(request.body))
    return reply.promise
  }
  const accepted = t.mock.fn()
  const retired = t.mock.fn()
  const { requestId } = draft.beginSubmission({ mode: 'queue', text: content[0].text, attachments: [],
    onAccept: accepted, onRetire: retired })
  const sending = draft.prompt(content, 'queue', undefined, requestId)
  assert.equal(submitted.length, 2)
  assert.equal(submitted[0].threadId, submitted[1].threadId)
  assert.equal(submitted[0].clientUserMessageId, submitted[1].clientUserMessageId)
  assert.equal(draft.getSnapshot().pendingSubmissions[0]?.text, content[0].text)
  // 恢复丢失的首发回执时，历史仍保留最早提交的 ID。
  const nativeRequestId = 'original-attempt'
  reply.resolve(Response.json({ thread: native, clientUserMessageId: nativeRequestId }))
  assert.equal((await sending).ok, true)
  t.mock.timers.tick(0)
  const view = page.view()
  assert.equal(view.sessionId, native.id)
  assert.deepEqual(view.binding.session.getSnapshot().pendingSubmissions.map(item => item.requestId), [nativeRequestId])
  assert.equal(accepted.mock.callCount(), 1)
  assert.equal(retired.mock.callCount(), 0)

  const emit = frame => page.source().onmessage({ data: JSON.stringify(frame) })
  await emit({ type: 'snapshot', page: { data: [] }, mode: 'live', status: { type: 'idle' } })
  assert.equal(view.binding.session.getSnapshot().pendingSubmissions[0]?.text, content[0].text)
  await emit({ type: 'change', turn: { id: 'first', status: 'inProgress' },
    items: [{ type: 'userMessage', id: 'sent', clientId: nativeRequestId, content }] })
  assert.deepEqual(view.binding.session.getSnapshot().pendingSubmissions, [])
  assert.equal(retired.mock.callCount(), 1)
})

test('空会话审查刷新后重试原提交，收到回执后才开启下一次审查', async t => {
  const page = mockDraftPage(t)
  const workspace = { cwd: '/workspace' }
  const submitted = []
  const native = { id: 'review-native', ...workspace, status: { type: 'idle' } }
  globalThis.fetch = async (url, request) => {
    if (url.pathname !== '/api/codex/command-action') return Response.json({})
    submitted.push(JSON.parse(request.body))
    if (submitted.length === 1) throw new TypeError('审查 HTTP 回执丢失')
    return Response.json({ thread: native })
  }
  const id = await page.reload().create(workspace)
  const command = { action: 'review', target: { type: 'uncommittedChanges' } }
  const review = () => page.view().binding.session.runCommand(command)
  page.openSession(id)
  await assert.rejects(review, /审查 HTTP 回执丢失/)

  assert.equal(await page.reload().create(workspace), id)
  page.openSession(id)
  assert.equal((await review()).thread.id, native.id)
  assert.deepEqual(submitted[0], submitted[1])
  assert.notEqual(submitted[1].clientUserMessageId, id, '审查与输入栏首发使用独立标识')
  t.mock.timers.tick(0)
  assert.equal(page.view().sessionId, native.id)

  assert.equal(await page.reload().create(workspace), id, '审查保留输入栏草稿')
  page.openSession(id)
  await review()
  assert.equal(submitted[2].threadId, id)
  assert.notEqual(submitted[2].clientUserMessageId, submitted[1].clientUserMessageId)
})

test('忙碌会话立即显示排队和插话，插话短暂入队后仍保留聊天气泡', async t => {
  const source = mockTransport(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'busy' })
  const input = createSessionInput(ctx, 'busy', history, { getSnapshot: () => undefined, clear() {} })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const content = [{ type: 'text', text: '补充内容' }]
  const snapshot = () => history.session.getSnapshot().pendingSubmissions
  const status = { type: 'active', activeFlags: [] }
  await emit({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask])] }, mode: 'live', status })
  const queued = input.beginSubmission({ mode: 'queue', text: content[0].text, attachments: [] })
  assert.equal(snapshot()[0]?.placement, 'queued')
  queued.abandon()

  const reply = Promise.withResolvers()
  globalThis.fetch = () => reply.promise
  const { requestId } = input.beginSubmission({ mode: 'steer', text: content[0].text, attachments: [] })
  assert.equal(snapshot()[0]?.placement, 'steering')
  const sending = input.prompt(content, 'steer', undefined, requestId)
  await emit({ type: 'queue', submissions: [{ id: 'fallback', clientUserMessageId: requestId, input: content }] })
  await emit({ type: 'queue', submissions: [] })
  reply.resolve(Response.json({}))
  assert.equal((await sending).ok, true)
  assert.equal(snapshot()[0]?.requestId, requestId)
  await emit({ type: 'change', turn: { id: 'next', status: 'inProgress' },
    items: [{ type: 'userMessage', id: 'steered', clientId: requestId, content }] })
  assert.deepEqual(snapshot(), [])
})

test('待发插话副本保留在队列区域，不参与再次插话或编辑器草稿提交', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const model = { getSnapshot: () => undefined }
  const input = createSessionInput({ effect() {} }, 'thread', history, model)
  const originalImage = globalThis.Image
  t.after(() => { globalThis.Image = originalImage })
  globalThis.Image = class {
    naturalWidth = 1
    naturalHeight = 1
    decode() {}
  }
  const requests = []
  const reply = Promise.withResolvers()
  const image = 'data:image/png;base64,AA=='
  globalThis.fetch = (url, options) => {
    if (url === image) return new Response(new Uint8Array([0]), { headers: { 'Content-Type': 'image/png' } })
    requests.push(JSON.parse(options.body))
    return reply.promise
  }
  const emitter = frame => source().onmessage({ data: JSON.stringify(frame) })
  const file = { attachmentId: 'sha256:' + 'a'.repeat(64), name: '报告.txt', bytes: 4 }
  const item = { id: 'queued', clientUserMessageId: 'client-id', input: [
    { type: 'text', text: 'A' }, { type: 'image', url: image }, fileAttachmentInput(file, '/stored/报告.txt'),
  ] }
  const other = { id: 'other', clientUserMessageId: 'other-id', input: [{ type: 'text', text: '其他待发项' }] }
  const active = { type: 'active', activeFlags: [] }
  await emitter({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask])] }, mode: 'history', status: active })
  await emitter({ type: 'queue', submissions: [item, other] })
  const sending = input.updateQueue(item.id, { kind: 'steer' })
  assert.deepEqual(requests, [{ action: 'queue', threadId: 'thread', queuedSubmissionId: item.id, operation: 'steer', expectedTurnId: 'current' }])

  await emitter({ type: 'queue', submissions: [other], steers: [{ item, status: 'steering' }] })
  const inbox = history.session.projections.faceOf('inbox')
  const pending = inbox.getSnapshot().queuedSteers[0]
  assert.equal(pending.placement, 'queued')
  assert.equal(pending.text, 'A')
  assert.equal(pending.attachments[0].value.previewUrl, image)
  assert.deepEqual(pending.attachments[1], {
    type: 'file', value: { ...file, downloadUrl: 'api/codex/file-download?' + new URLSearchParams({
      threadId: 'thread', queuedSubmissionId: item.id, attachmentId: file.attachmentId, name: file.name,
    }) },
  })
  assert.deepEqual(inbox.getSnapshot()['next-turn'].map(row => row.id), [other.id])
  assert.deepEqual(history.session.getSnapshot().pendingSubmissions, [])
  reply.resolve(Response.json({ error: '断线', reason: 'queue-steer-unknown' }, { status: 409 }))
  assert.equal((await sending).ok, false)
  await emitter({ type: 'queue', submissions: [other], steers: [{ item, status: 'unconfirmed' }] })
  assert.equal(inbox.getSnapshot().queuedSteers[0].status, 'unconfirmed')
  await emitter({ type: 'queue', submissions: [other] })
  assert.equal(inbox.getSnapshot().queuedSteers, undefined)
  const delivered = { type: 'userMessage', id: 'delivered', clientId: item.clientUserMessageId, content: item.input }
  await emitter({ type: 'change', turn: { id: 'current', status: 'inProgress' }, items: [delivered] })
  const message = history.events.getSnapshot().entries.find(({ event }) =>
    event.type === 'user/message' && event.data.id === delivered.id)
  assert.deepEqual(message.event.data.content.find(part => part.type === 'file')?.attachment, {
    ...file, downloadUrl: 'api/codex/file-download?' + new URLSearchParams({
      threadId: 'thread', turnId: 'current', itemId: delivered.id, attachmentId: file.attachmentId, name: file.name,
    }),
  })
})

test('取消的原始调用能补入已载入的历史轮次，并随原生回退移除', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const turnId = 'cancelled-turn'
  const input = 'const reply = await tools.exec_command({cmd:"pwd"}); text(reply);'
  const output = 'aborted by user after 8.9s'
  const cancelled = { turnId, id: 'raw-call', name: 'exec', input, output, startedAtMs: 100_016, completedAtMs: 100_025 }
  const laterInTurn = { ...answer, id: 'adapter-comment', completedAtMs: 100_030 }
  await emit({ type: 'snapshot', page: { data: [turn('later', 'completed', [answer]), turn(turnId, 'interrupted', [ask, laterInTurn])] },
    mode: 'history', status: { type: 'idle' } })
  const cancelledFrame = { type: 'rollout-facts', cancelledToolCalls: [cancelled] }
  await emit(cancelledFrame)
  await emit(cancelledFrame)
  const entries = history.events.getSnapshot().entries
  const results = entries.filter(({ event }) => event.type === 'tool/result')
  assert.equal(results.length, 1)
  assert.equal(results[0].event.data.message.content[0].text, output)
  assert.equal(results[0].event.data.message.isError, true)
  const laterEntry = entries.find(({ event }) => event.type === 'assistant/message' && event.data.message.id === laterInTurn.id)
  assert.ok(results[0].event.seq < laterEntry.event.seq)
  const call = entries.find(({ event }) => event.type === 'tool/call').event
  assert.equal(JSON.parse(call.data.arguments).input, input)
  assert.equal(call.data.turn, results[0].event.data.turn)
  await source().onopen()
  assert.equal(history.events.getSnapshot().entries.some(({ event }) => event.type === 'tool/result'), false)
  await emit(cancelledFrame)
  assert.equal(history.events.getSnapshot().entries.some(({ event }) => event.type === 'tool/result'), true)
  await emit({ type: 'rollout-facts', cancelledToolCalls: [] })
  assert.equal(history.events.getSnapshot().entries.some(({ event }) => event.type === 'tool/result'), false)
})

test('只有指定了缺失处理的链接在文件不存在时改用预览，文件恢复后仍走侧栏', async () => {
  const opened = []
  const chat = { options: { id: 'chat' }, component: () => null, inject: () => ({
    resolveFilePath: path => '/repo/' + path,
    openFile: (path, options) => opened.push([path, options?.line]),
  }) }
  let filesTab = true
  let status = 'not-found'
  const ctx = {
    effect: install => install(), inject: (_, install) => install(ctx), on: () => () => {},
    slots: { entries: slot => slot === 'conversation.view' ? [chat] : [] },
    sessions: { binding: () => undefined },
    sidebarRight: { mounted: { getSnapshot: () => 'thread' } },
    sidebarRightTabs: { get: () => filesTab ? {} : undefined },
    remote: { workspaceFiles: {
      list: async () => ({ ok: false, error: { code: 'workspace-file/' + status } }),
      stat: async () => ({ ok: false, error: { code: 'workspace-file/not-found' } }),
    } },
  }
  installWorkspaceLinks(ctx)
  const { openFile } = chat.inject('thread')
  const image = { onMissing: () => opened.push('preview') }
  await openFile('panel.png', image)
  await openFile('panel.png', { line: 5 })
  status = 'not-directory'
  await openFile('panel.png', image)
  status = 'permission-denied'
  await openFile('panel.png', image)
  filesTab = false
  await openFile('panel.png', image)
  assert.deepEqual(opened, ['preview', ['panel.png', 5], ['panel.png', undefined], ['panel.png', undefined], 'preview'])
})

test('查看图片先用轮次路径，工具返回后补齐已加载行的预览引用，重连清除旧引用', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const current = turn('current', 'inProgress', [{ type: 'imageView', path: '图 1.png', id: 'a' }])
  const result = () => history.events.getSnapshot().entries.find(({ event }) => event.type === 'tool/result').event.data
  await emit({ type: 'snapshot', page: { data: [current] }, mode: 'live' })
  await emit({ type: 'rollout-facts', turnWorkingDirectories: { current: '/repo' } })
  assert.deepEqual(result().meta, { path: '/repo/图 1.png', codexImageView: null })
  await emit({ type: 'rollout-facts', turnImageViews: { current: { a: 'preview' } } })
  assert.deepEqual(result().meta, { path: '/repo/图 1.png', codexImageView: 'preview' })
  assert.deepEqual(result().message.content, [{ type: 'text', text: '' }])
  await source().onopen()
  assert.equal(result().meta.codexImageView, null)
})

test('图片生成按原生轮次和条目找图，完成通知缺图时接收迟到的会话引用', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const item = { type: 'imageGeneration', status: 'completed', id: 'a', result: 'iVBORw0KGgo=' }
  const current = turn('current', 'inProgress', [item, { ...item, id: 'b', result: '', status: 'inProgress' }])
  const results = () => history.events.getSnapshot().entries.filter(({ event }) => event.type === 'tool/result')
  await emit({ type: 'snapshot', page: { data: [current] }, mode: 'live' })
  assert.equal(results().length, 1)
  assert.equal(history.session.generatedImage('current', 'a'), item.result)
  assert.equal(history.session.generatedImage('other', 'a'), undefined)
  await emit({ type: 'change', turn: { id: 'current' }, items: [{ ...item, id: 'b', result: '' }] })
  assert.equal(results()[1].event.data.meta, undefined)
  await emit({ type: 'rollout-facts', turnImageViews: { current: { b: 'saved' } } })
  assert.equal(results()[1].event.data.meta.codexImageView, 'saved')
  assert.equal(results()[0].event.data.meta.codexImageView, null)
  assert.ok(!JSON.stringify(results()).includes(item.result))
})

test('目录增量保留其他轮次的文件引用，删除与重连清除旧目录', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const text = '[文件](src/main.js)'
  const first = turn('first', 'completed', [{ ...answer, id: 'first-link', text }])
  const second = turn('second', 'completed', [{ ...answer, id: 'second-link', text }])
  const reply = id => history.events.getSnapshot().entries.find(({ event }) =>
    event.type === 'assistant/message' && event.data.message.id === `${id}-link`).event.data.message.content[0].text
  const directories = turnWorkingDirectories => emit({ type: 'rollout-facts', turnWorkingDirectories })
  await emit({ type: 'snapshot', page: { data: [second, first] }, mode: 'live' })
  await directories({ first: '/old' })
  await directories({ second: '/new' })
  assert.equal(reply('first'), '[文件](/old/src/main.js)')
  assert.equal(reply('second'), '[文件](/new/src/main.js)')

  await directories({ second: null })
  assert.equal(reply('first'), '[文件](/old/src/main.js)')
  assert.equal(reply('second'), text)
  await source().onopen()
  assert.equal(reply('first'), text)
})

test('初始化清理补录时投影失败，下次连接仍移除失效事件', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: activate => t.after(activate()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const round = turn('current', 'inProgress', [ask])
  const call = { turnId: round.id, id: 'cancelled', name: 'exec', input: 'pwd', output: 'aborted by user', completedAtMs: 100_020 }
  await emit({ type: 'snapshot', page: { data: [round] }, mode: 'live' })
  await emit({ type: 'rollout-facts', cancelledToolCalls: [call] })
  const hasCancelled = () => events.getSnapshot().entries.some(({ event }) => event.type === 'tool/result'
    && event.data.message.content[0].text === call.output)
  assert.equal(hasCancelled(), true)

  const stringify = JSON.stringify
  let failOnce = true
  t.mock.method(JSON, 'stringify', (value, ...options) => {
    if (failOnce && value?.event?.type === 'turn/start') {
      failOnce = false
      throw new Error('轮次投影失败')
    }
    return stringify(value, ...options)
  })
  assert.equal(await source().onopen(), false)
  assert.equal(hasCancelled(), true)
  await source().onopen()
  assert.equal(hasCancelled(), false)
})

test('实时问题使用原生请求身份，原生确认完成后清理当前投影', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const pending = history.session.projections.faceOf('codexQuestions')
  const emit = requests => source().onmessage({ data: JSON.stringify({ type: 'questions', requests }) })
  const request = { requestId: 41, itemId: 'item-native', isBlocking: true,
    questions: [{ id: 'native-question', question: '选哪个？', options: [{ label: '第一个' }] }],
  }
  assert.equal(source().options.questions, true)
  await emit([request])
  assert.deepEqual(pending.getSnapshot(), [request])
  await emit([])
  assert.deepEqual(pending.getSnapshot(), [])
})

test('归档会话接收队列投影时保留会话和目录的归档状态', async t => {
  const source = mockTransport(t)
  const thread = { id: 'archived-thread', archived: true, name: '原生标题', folder: '原生字段' }
  const store = createSnapshotStore({ selected: thread, threads: [thread] })
  const catalog = { store, acceptThread(summary) { store.set({ selected: summary, threads: [summary] }) } }
  const disposers = []
  t.after(() => disposers.reverse().forEach(dispose => dispose()))
  const ctx = { effect(install) { disposers.push(install()) } }
  const history = createCodexHistory(ctx, thread, catalog)
  await Promise.resolve()
  const emitQueue = submissions => source().onmessage({ data: JSON.stringify({ type: 'queue', submissions }) })
  const inbox = history.session.projections.faceOf('inbox')
  await emitQueue([{ id: 'queued', clientUserMessageId: 'client', input: [{ type: 'text', text: '待发内容' }] }])
  assert.equal(inbox.getSnapshot()['next-turn'][0].content[0].text, '待发内容')
  await emitQueue([])
  assert.deepEqual(inbox.getSnapshot()['next-turn'], [])
  assert.equal(history.session.getSnapshot().archived, true)
  assert.deepEqual(store.getSnapshot().threads[0], thread)
})

test('切换会话与断线都撤下实时交互，已排入队列的旧审批不会出现在新连接', async t => {
  const source = mockTransport(t)
  const thread = { id: 'thread' }
  const catalog = { store: createSnapshotStore({ selected: thread }) }
  const disposers = []
  t.after(() => disposers.reverse().forEach(dispose => dispose()))
  const history = createCodexHistory({ effect(install) { disposers.push(install()) } }, thread, catalog)
  await Promise.resolve()
  const approvals = history.session.projections.faceOf('codexApprovals')
  const questions = history.session.projections.faceOf('codexQuestions')
  const mcp = history.session.projections.faceOf('codexMcpRequests')
  const first = source()
  const emit = (from, type, request) => from.onmessage({ data: JSON.stringify({ type, requests: [request] }) })
  async function show(from, key) {
    await emit(from, 'approvals', { key })
    await emit(from, 'questions', { key, itemId: key, questions: [{ id: key, question: '继续吗？' }] })
    await emit(from, 'mcp-requests', { key })
    for (const store of [approvals, questions, mcp]) assert.equal(store.getSnapshot()[0].key, key)
  }
  assert.equal(first.options.questions, true)
  await show(first, 'shown')

  const stale = emit(first, 'approvals', { key: 'stale' })
  catalog.store.set({ selected: { id: 'different' } })
  const passive = source()
  assert.equal(first.closed, true)
  assert.equal(passive.options.questions, false)
  catalog.store.set({ selected: thread })
  assert.equal(passive.closed, true)
  await stale
  for (const store of [approvals, questions, mcp]) assert.deepEqual(store.getSnapshot(), [])

  await show(source(), 'current')
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', page: { data: [] }, mode: 'live', status: { type: 'idle' } }) })
  await source().onerror()
  for (const store of [approvals, questions, mcp]) assert.deepEqual(store.getSnapshot(), [])
})

test('异步问答随当前轮次的原生条目弹出，即使没有等待状态或后面还有回复', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const status = { type: 'active', activeFlags: [] }
  const asyncItem = { id: 'ask-options', type: 'agentMessage', phase: 'final_answer', delivery: 'async',
    text: 'Choose an environment\n- Staging\n- Production\n\nAny notes?',
    questions: [{ title: 'Choose an environment', options: ['Staging', 'Production'] }, { title: 'Any notes?', options: null }],
  }
  const displayed = () => history.session.projections.faceOf('codexQuestions').getSnapshot()
  await emit({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask])] }, mode: 'live', status })
  assert.deepEqual(displayed(), [])
  await emit({ type: 'change', turn: { id: 'current', status: 'inProgress' }, items: [asyncItem] })
  const transcript = history.events.getSnapshot().entries.map(({ event }) => event)
    .filter(event => event.type === 'assistant/message')
  assert.deepEqual(transcript.map(({ data }) => data.message.content), [[{ type: 'text', text: asyncItem.text }]])
  const [request] = displayed()
  assert.equal(request?.kind, 'async')
  assert.equal(request.turnId, 'current')
  assert.equal(request.itemId, 'ask-options')
  assert.deepEqual(request.questions.map(question => question.id), [
    '["request_user_input_async","ask-options",0]', '["request_user_input_async","ask-options",1]',
  ])
  await emit({ type: 'change', turn: { id: 'current', status: 'completed' }, items: [answer] })
  assert.deepEqual(displayed().map(question => question.itemId), ['ask-options'])
  const text = '<send_user_message_question_reply>{"questionItemId":"[\\"request_user_input_async\\",\\"ask-options\\",0]","question":"Choose an environment","answer":"Staging"}</send_user_message_question_reply>'
  const queued = { id: 'pending-answer', input: [{ type: 'text', text }] }
  await emit({ type: 'queue', submissions: [queued] })
  assert.deepEqual(displayed()[0].questions.map(question => question.index), [1])
  await emit({ type: 'queue', submissions: [], steers: [{ item: queued, status: 'unconfirmed' }] })
  assert.deepEqual(displayed()[0].questions.map(question => question.index), [1])
  await emit({ type: 'change', turn: { id: 'next', status: 'inProgress' }, items: [] })
  assert.deepEqual(displayed(), [])
})

test('补页读到原题后更新已显示的答复和只读面板，回退后不残留已答记录', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const snapshot = () => history.events.getSnapshot()
  const settled = () => history.session.projections.faceOf('userQuestions').getSnapshot().settled
  const reply = { questionItemId: '["request_user_input_async","source",0]', question: '部署到哪里？', answer: '测试' }
  const text = `<send_user_message_question_reply>${JSON.stringify(reply)}</send_user_message_question_reply>`
  const saved = turn('later', 'completed', [{ type: 'userMessage', id: 'reply', content: [{ type: 'text', text }] }])
  const original = turn('earlier', 'completed', [{ type: 'agentMessage', id: 'source',
    questions: [{ title: reply.question, options: ['测试', '生产'] }] }])
  await emit({ type: 'snapshot', page: { data: [saved], nextCursor: 'older' }, mode: 'history' })
  const call = () => snapshot().entries.find(({ event }) => event.type === 'tool/call').event
  const before = call()
  assert.equal(JSON.parse(before.data.arguments).questions[0].options, undefined)
  globalThis.fetch = async () => Response.json({ data: [original], nextCursor: null })
  await history.session.loadOlder()
  assert.equal(call().seq, before.seq)
  assert.deepEqual(JSON.parse(call().data.arguments).questions[0].options, [{ label: '测试' }, { label: '生产' }])
  assert.equal(snapshot().change.kind, 'replace')
  assert.deepEqual(settled(), [{ callId: 'reply', answers: [{ id: '0', selected: ['测试'] }] }])

  // 原生工具行只为能配对的已答记录提供「查看回答」。检查面板实际收到的选项和选中值。
  const result = snapshot().entries.find(({ event }) => event.type === 'tool/result').event
  const state = toolDefinition.start({}, { event: call() })
  const { root } = toolDefinition.update({ state }, { event: result })
  let record
  const row = AskQuestionRow({ callId: root.callId, toolName: root.name, block: root, t: key => key,
    useProjection: (key, select) => select(history.session.projections.faceOf(key).getSnapshot()),
    reviewPanel(id, data) { assert.equal(id, 'reply'); record = data; return true },
  })
  assert.equal(row.props.panelLabel, 'ask.review')
  row.props.openPanel()
  assert.deepEqual(record.questions[0].options, [{ label: '测试' }, { label: '生产' }])
  assert.deepEqual(record.answers, settled()[0].answers)
  await emit({ type: 'snapshot', page: { data: [original] }, replace: true, mode: 'history' })
  assert.deepEqual(settled(), [])
})

function questionSession(t) {
  const source = mockTransport(t)
  const ctx = { effect: install => t.after(install()) }
  const history = createCodexHistory(ctx, { id: 'questions' })
  const input = createSessionInput(ctx, 'questions', history, { getSnapshot: () => undefined, clear() {} })
  const session = { ...history.session, ...input }
  const remote = { answer() {} }
  const slots = { inject() {}, entries: () => [] }
  installNativeQuestions({ ...ctx, slots, locale: { register() {}, bind: () => key => key },
    inject(services, install) {
      if (services.includes('remote.userQuestions')) install({ ...ctx, slots, on: () => () => {},
        get: () => remote, sessions: { binding: () => ({ session }) } })
    } })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const asyncItem = { id: 'async', type: 'agentMessage', questions: [{ title: '部署到哪里？', options: ['测试环境'] }] }
  return { history, session, remote, emit, asyncItem }
}

test('异步答复被自动领取后立即中断，空轮次撤下回显，重连和后续回复不再显示旧答案', async t => {
  const { history, session, remote, emit, asyncItem } = questionSession(t)
  const original = turn('original', 'completed', [ask, asyncItem])
  const status = { type: 'idle' }
  const snapshot = data => emit({ type: 'snapshot', page: { data }, mode: 'live', status })
  await snapshot([original])
  const echoes = () => session.getSnapshot().pendingSubmissions
  const response = Promise.withResolvers()
  globalThis.fetch = () => response.promise
  const sending = remote.answer('questions', asyncItem.id, { answers: [
    { id: '["request_user_input_async","async",0]', selected: ['测试环境'] },
  ] })
  assert.equal(echoes()[0].placement, 'transcript')
  response.resolve(Response.json({ submitted: true }))
  await sending
  await emit({ type: 'change', turn: turn('empty', 'inProgress', []) })
  assert.equal(echoes().length, 1)
  const stopped = turn('empty', 'interrupted', [])
  await emit({ type: 'change', turn: stopped })
  assert.deepEqual(echoes(), [])
  await snapshot([turn('later', 'completed', [ask, answer]), stopped, original])
  assert.deepEqual(echoes(), [])
  assert.deepEqual(session.projections.faceOf('userQuestions').getSnapshot().settled, [])
  assert.equal(history.events.getSnapshot().entries.filter(({ event }) => event.type === 'user/message').length, 2)
})

test('队列已确认异步答复但 HTTP 回执丢失，队首离开后仍按原生中断状态撤下回显', async t => {
  const { session, remote, emit, asyncItem } = questionSession(t)
  const original = turn('original', 'completed', [ask, asyncItem])
  await emit({ type: 'snapshot', page: { data: [original] }, mode: 'live', status: { type: 'idle' } })
  const response = Promise.withResolvers()
  globalThis.fetch = () => response.promise
  const sending = remote.answer('questions', asyncItem.id, { answers: [
    { id: '["request_user_input_async","async",0]', selected: ['测试环境'] },
  ] })
  const echoes = () => session.getSnapshot().pendingSubmissions
  const queued = { id: 'brief', clientUserMessageId: echoes()[0].requestId, input: [{ type: 'text', text: '测试环境' }] }
  await emit({ type: 'queue', submissions: [queued] })
  await emit({ type: 'queue', submissions: [] })
  response.resolve(Response.json({ error: '未收到回执' }, { status: 503 }))
  assert.equal((await sending).value, true)
  assert.equal(echoes().length, 1)
  await emit({ type: 'change', turn: turn('empty', 'interrupted', []) })
  assert.deepEqual(echoes(), [])
})

test('问答面板提交后立即显示答案，原生异步历史接手，实时答复保留遮罩', async t => {
  const { history, session, remote, emit, asyncItem } = questionSession(t)
  const status = { type: 'active', activeFlags: ['waitingOnUserInput'] }
  await emit({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask, asyncItem])] }, mode: 'live', status })
  const echoes = () => session.getSnapshot().pendingSubmissions
  let request
  let url
  let response = Promise.withResolvers()
  globalThis.fetch = (target, options) => {
    url = target.pathname
    request = JSON.parse(options.body)
    return response.promise
  }

  const asyncId = '["request_user_input_async","async",0]'
  assert.equal((await remote.answer('questions', asyncItem.id, { answers: [{ id: asyncId, selected: [] }] })).value, true)
  assert.equal(url, undefined)
  assert.deepEqual(echoes(), [])
  assert.equal(session.projections.faceOf('userQuestions').getSnapshot().active[0]?.callId, asyncItem.id)

  const sending = remote.answer('questions', asyncItem.id, { answers: [{ id: asyncId, selected: ['测试环境'] }] })
  assert.equal(url, '/api/codex/async-question-answer')
  assert.equal(echoes()[0]?.text, '部署到哪里？\n测试环境')
  assert.equal(echoes()[0]?.placement, 'steering')
  assert.equal(request.clientUserMessageId, echoes()[0]?.requestId)
  const reply = { questionItemId: asyncId, question: '部署到哪里？', answer: '测试环境' }
  const content = [{ type: 'text', text: `<send_user_message_question_reply>${JSON.stringify([reply])}</send_user_message_question_reply>` }]
  const queued = { id: 'briefly-queued', clientUserMessageId: request.clientUserMessageId, input: content }
  await emit({ type: 'queue', submissions: [queued] })
  assert.equal(echoes().length, 1)
  response.resolve(Response.json({ submitted: true }))
  assert.equal((await sending).ok, true)
  assert.equal(echoes().length, 1)
  await emit({ type: 'change', turn: { id: 'current', status: 'inProgress' },
    items: [{ type: 'userMessage', id: 'saved-answer', clientId: request.clientUserMessageId, content }] })
  // 历史先接手时应立即停用聊天回显，同时仍用其 ID 隐藏队列里迟到的旧行。
  assert.deepEqual(echoes().filter(item => item.placement !== 'queued'), [])
  await emit({ type: 'queue', submissions: [] })
  assert.deepEqual(echoes(), [])
  const answers = () => history.events.getSnapshot().entries.filter(({ event }) => event.type === 'tool/result' && event.data.meta?.codexQuestionReply)
  assert.equal(answers().length, 1)
  const review = session.projections.faceOf('userQuestions').getSnapshot().settled
  assert.deepEqual(review, [{ callId: 'saved-answer', answers: [{ id: '0', selected: ['测试环境'] }] }])
  assert.deepEqual(JSON.parse(answers()[0].event.data.message.content[0].text).answers, review[0].answers)

  await emit({ type: 'questions', requests: [{ requestId: 1, itemId: 'native', turnId: 'current',
    questions: [{ id: 'token', question: '输入令牌', isSecret: true }] }] })
  response = Promise.withResolvers()
  const submitted = { answers: [{ id: 'token', selected: [], custom: 'private-value' }] }
  const rejected = remote.answer('questions', 'native', submitted)
  assert.equal(url, '/api/codex/question-answer')
  assert.equal(echoes()[0]?.text, '输入令牌\nsecretAnswer')
  assert.deepEqual(request.answers, { token: { answers: ['user_note: private-value'] } })
  response.resolve(Response.json({ error: '原生请求失败' }, { status: 503 }))
  await assert.rejects(rejected, /原生请求失败/)
  assert.deepEqual(echoes(), [])
  assert.equal(answers().length, 1)

  response = Promise.withResolvers()
  // 实时应答有可能先于对应轮次的历史增量到达。
  await emit({ type: 'questions', requests: [{ requestId: 2, itemId: 'native', turnId: 'not-yet-saved',
    questions: [{ id: 'token', question: '输入令牌', isSecret: true }] }] })
  const retry = remote.answer('questions', 'native', submitted)
  response.resolve(Response.json({ submitted: true }))
  assert.equal((await retry).ok, true)
  assert.equal(echoes()[0]?.text, '输入令牌\nsecretAnswer')
  await emit({ type: 'change', turn: { id: 'not-yet-saved', status: 'inProgress' }, items: [{ ...ask, id: 'new-ask' }] })
  assert.deepEqual(echoes(), [])
  const confirmed = history.events.getSnapshot().entries.filter(({ event }) => event.type === 'user/message'
    && event.data.source.kind === 'user-question-reply')
  assert.equal(confirmed.length, 1)
  assert.equal(JSON.parse(confirmed[0].event.data.content[0].text).answers[0].custom, 'secretAnswer')
})

test('归档会话从只读历史同时显示异步问题正文与原生问答面板', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'archived', archived: true })
  const question = { id: 'archived-question', type: 'agentMessage', delivery: 'async', text: '',
    questions: [{ title: '部署到哪里？', options: ['测试环境', '正式环境'] }] }
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', archived: true,
    page: { data: [turn('saved-question', 'completed', [ask, question])] }, mode: 'history', status: { type: 'notLoaded' },
  }) })
  const reply = history.events.getSnapshot().entries.find(({ event }) => event.type === 'assistant/message')
  assert.equal(reply.event.data.message.content[0].text, '**部署到哪里？**\n\n- 测试环境\n- 正式环境')
  const [pending] = history.session.projections.faceOf('userQuestions').getSnapshot().active
  assert.equal(pending.callId, question.id)
  assert.deepEqual(pending.questions[0].options.map(option => option.label), question.questions[0].options)
  assert.equal(history.session.getSnapshot().archived, true)
  assert.deepEqual(history.session.getSnapshot().live.status, { type: 'notLoaded' })
})

test('轮内详情按原生顺序补齐摘要，保留已有消息身份', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const firstReply = { ...answer, id: 'earlier-reply', text: '前面的消息' }
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', page: { data: [
    { ...turn('summary', 'completed', [ask, answer]), itemsView: 'summary' },
  ] } }) })
  const detail = history.session.projections.faceOf('historyDetails')
  assert.ok(detail.getSnapshot().summary)
  const cursors = []
  globalThis.fetch = async input => {
    const url = new URL(input)
    assert.equal(url.pathname, '/api/codex/history-items')
    assert.equal(url.searchParams.get('turnId'), 'summary')
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    return Response.json(cursor ? { data: [answer], nextCursor: null } : { data: [ask, firstReply], nextCursor: 'next' })
  }
  const replies = () => history.events.getSnapshot().entries.filter(({ event }) => event.type === 'assistant/message')
    .map(({ event }) => event.data.message.id)
  await history.session.loadHistoryDetails('summary')
  assert.deepEqual(replies(), ['earlier-reply', 'answer'])
  assert.ok(detail.getSnapshot().summary)
  await history.session.loadHistoryDetails('summary')
  assert.deepEqual(replies(), ['earlier-reply', 'answer'])
  assert.equal(detail.getSnapshot().summary, undefined)
  assert.deepEqual(cursors, [null, 'next'])
})

test('轮内向前补页保持已读回复和后续轮次的上下文序号，早期轮次不与新记录重叠', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const send = frame => source().onmessage({ data: JSON.stringify(frame) })
  const view = session.projections.faceOf('contextTimeline')
  const recent = { ...answer, id: 'recent', text: '较近的进度' }
  const earlier = { ...answer, id: 'earlier', text: '较早的进度' }
  const old = turn('old', 'completed', [{ ...ask, id: 'old-input' }, { ...answer, id: 'old-output' }])
  const later = turn('later', 'completed', [{ ...ask, id: 'next-input' }, { ...answer, id: 'next-output' }])
  const summary = { ...turn('long', 'completed', [ask, answer]), itemsView: 'summary', historyItemsBefore: answer.id }
  await send({ type: 'snapshot', mode: 'live', historyMode: 'paginated', page: { data: [later, summary, old] } })
  const usage = { uncachedInputTokens: 20, outputTokens: 5 }
  await send({ type: 'rollout-facts', turnContexts: { long: { turn: 2 }, later: { turn: 3 } }, turnModelCalls: {
    long: [earlier, recent, answer].map(({ id }, index) => ({ index, messageId: id, usage })),
    later: [{ index: 0, messageId: 'next-output', usage }],
  } })
  const original = events.getSnapshot()
  const initial = view.getSnapshot().requests.slice(-2).map(row => row.seq)
  const seq = id => events.getSnapshot().entries.find(({ event }) => event.data.message?.id === id).event.seq
  assert.deepEqual(initial, [seq('answer'), seq('next-output')])
  globalThis.fetch = async url => Response.json(new URL(url).searchParams.has('cursor')
    ? { data: [earlier, ask], nextCursor: null } : { data: [recent], nextCursor: 'previous' })
  assert.equal(await session.loadHistoryDetails('long'), true)
  const recentSeq = seq('recent')
  assert.deepEqual(view.getSnapshot().requests.slice(-3).map(row => row.seq), [recentSeq, ...initial])
  assert.equal(await session.loadHistoryDetails('long'), true)
  assert.deepEqual(view.getSnapshot().requests.map(row => row.seq), [seq('earlier'), recentSeq, ...initial])
  assert.deepEqual(events.getSnapshot().entries, projectCodexTurns([old, turn('long', 'completed', [ask, earlier, recent, answer]), later]))
  assert.deepEqual(original.entries, projectCodexTurns([old, summary, later]))
})

test('轮内补读取消后可立即接管，定位与手动展开共享新请求，旧回执不能覆盖新内容', async t => {
  const source = mockTransport(t)
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', page: { data: [
    { ...turn('summary', 'completed', [ask, answer]), itemsView: 'summary' },
  ] } }) })
  const requests = []
  globalThis.fetch = (_, { signal }) => {
    const result = Promise.withResolvers()
    requests.push({ signal, ...result })
    return result.promise
  }
  const detach = session.attachHistoryView({ prepend: run => run() })
  const old = session.loadHistoryDetails('summary')
  await new Promise(setImmediate)
  detach()
  assert.equal(requests[0].signal.aborted, true)
  const lookup = session.findMessage({ turnId: 'summary', itemId: 'new' })
  const current = session.loadHistoryDetails('summary')
  await new Promise(setImmediate)
  assert.equal(requests.length, 2)
  const page = id => Response.json({ data: [ask, { ...answer, id }, answer], nextCursor: null })
  requests[1].resolve(page('new'))
  assert.equal(await current, true)
  assert.ok(await lookup)
  requests[0].resolve(page('old'))
  assert.equal(await old, false)
  const replies = events.getSnapshot().entries.filter(({ event }) => event.type === 'assistant/message')
  assert.deepEqual(replies.map(({ event }) => event.data.message.id), ['new', 'answer'])
})

test('没有更早轮次时，仍从最近活动自动补齐长轮次', { timeout: 1500 }, async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const details = history.session.projections.faceOf('historyDetails')
  const requests = []
  const recent = { ...answer, id: 'recent', text: '最近的活动' }
  const earlier = { ...answer, id: 'earlier', text: '较早的活动' }
  const last = Promise.withResolvers()
  const latestShown = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const replies = () => history.events.getSnapshot().entries.filter(({ event }) => event.type === 'assistant/message')
    .map(({ event }) => event.data.message.id)
  t.after(() => last.resolve())
  t.after(history.events.subscribe(() => { if (replies().includes('recent')) latestShown.resolve() }))
  t.after(details.subscribe(() => { if (!details.getSnapshot().long) finished.resolve() }))
  globalThis.fetch = async target => {
    const url = new URL(target)
    requests.push([url.pathname, url.searchParams.get('sortDirection'), url.searchParams.get('cursor')])
    if (url.searchParams.has('cursor')) {
      await last.promise
      return Response.json({ data: [earlier, ask], nextCursor: null })
    }
    return Response.json({ data: [answer, recent], nextCursor: 'before-recent' })
  }
  t.after(history.session.attachHistoryView({ prepend: operation => operation() }))
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', historyMode: 'paginated',
    preferences: { openTurns: 15, manualTurns: 15, prefetch: false },
    page: { data: [{ ...turn('long', 'completed', [ask, answer]), itemsView: 'summary' }] },
  }) })
  await Promise.race([latestShown.promise, new Promise(setImmediate)])
  assert.deepEqual(replies(), ['recent', 'answer'])
  last.resolve()
  await finished.promise
  assert.deepEqual(replies(), ['earlier', 'recent', 'answer'])
  assert.deepEqual(requests, [
    ['/api/codex/history-items', 'desc', null], ['/api/codex/history-items', 'desc', 'before-recent'],
  ])
})

test('进行中的长轮次从首屏锚点向前补齐，同时保留实时追加和终态', { timeout: 1500 }, async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const recent = { ...answer, id: 'recent' }
  const prior = { ...answer, id: 'prior' }
  const requested = Promise.withResolvers()
  const page = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const details = history.session.projections.faceOf('historyDetails')
  const replies = () => history.events.getSnapshot().entries.flatMap(({ event }) =>
    event.type === 'assistant/message' ? [event.data.message.id] : [])
  globalThis.fetch = async input => {
    requested.resolve(new URL(input))
    return page.promise
  }
  t.after(() => page.resolve(Response.json({ data: [], nextCursor: null })))
  t.after(history.session.attachHistoryView({ prepend: operation => operation() }))
  t.after(details.subscribe(() => { if (!details.getSnapshot().long) finished.resolve() }))
  await emit({ type: 'snapshot', mode: 'live', historyMode: 'paginated', page: { data: [
    { ...turn('long', 'inProgress', [ask, recent]), itemsView: 'summary', historyItemsBefore: recent.id },
  ] } })
  assert.deepEqual(replies(), ['recent'])
  assert.equal((await requested.promise).searchParams.get('beforeItem'), recent.id)
  await emit({ type: 'change', turn: { id: 'long', status: 'completed' }, items: [answer] })
  assert.deepEqual(replies(), ['recent', 'answer'])
  const liveEnd = history.events.getSnapshot().entries.at(-1).event
  page.resolve(Response.json({ data: [prior, ask], nextCursor: null }))
  await finished.promise
  assert.deepEqual(replies(), ['prior', 'recent', 'answer'])
  assert.equal(liveEnd.type, 'turn/end')
  assert.equal(history.events.getSnapshot().entries.at(-1).event.seq, liveEnd.seq)
})

test('没有续读检查点的新快照会补齐同轮新增锚点之前的活动', { timeout: 1500 }, async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = items => source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', historyMode: 'paginated',
    page: { data: [items] } }) })
  const saved = { ...answer, id: 'saved' }
  const missing = { ...answer, id: 'missing' }
  const recent = { ...answer, id: 'recent' }
  const updated = Promise.withResolvers()
  const replies = () => history.events.getSnapshot().entries.flatMap(({ event }) =>
    event.type === 'assistant/message' ? [event.data.message.id] : [])
  globalThis.fetch = async url => {
    assert.equal(new URL(url).searchParams.get('beforeItem'), recent.id)
    return Response.json({ data: [missing, saved, ask], nextCursor: null })
  }
  t.after(history.session.attachHistoryView({ prepend: operation => operation() }))
  t.after(history.events.subscribe(() => { if (replies().includes('missing')) updated.resolve() }))
  await emit({ ...turn('long', 'inProgress', [ask, saved]), itemsView: 'full' })
  await emit({ ...turn('long', 'inProgress', [ask, recent]), itemsView: 'summary', historyItemsBefore: recent.id })
  await Promise.race([updated.promise, new Promise(setImmediate)])
  assert.deepEqual(replies(), ['saved', 'missing', 'recent'])
})

test('手动继续读取时先发布已收到的一轮，后续轮次到达后再向前插入', async t => {
  const source = mockTransport(t)
  const second = Promise.withResolvers()
  t.after(() => second.resolve())
  const first = Promise.withResolvers()
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const turns = () => history.events.getSnapshot().entries.filter(({ event }) => event.type === 'turn/start')
    .map(({ event }) => event.data.codexTurnId)
  const stop = history.events.subscribe(() => {
    if (turns().includes('near')) first.resolve()
  })
  t.after(stop)
  const preferences = { firstItems: 1000, firstMiB: 1, openTurns: 15, manualTurns: 2, prefetch: false }
  const encode = (id, nextCursor, done) => new TextEncoder().encode(`data: ${JSON.stringify({
    page: { data: [turn(id, 'completed', [])], nextCursor }, done,
  })}\n\n`)
  globalThis.fetch = async url => {
    assert.equal(new URL(url).pathname, '/api/codex/history-older')
    async function* pages() {
      yield encode('near', 'older', false)
      await second.promise
      yield encode('far', 'more', true)
    }
    return new Response(ReadableStream.from(pages()), { headers: { 'Content-Type': 'text/event-stream' } })
  }
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', preferences,
    page: { data: [turn('current', 'completed', [])], nextCursor: 'near' } }) })
  const finished = Promise.withResolvers()
  t.after(history.events.subscribe(() => { if (turns().includes('far')) finished.resolve() }))
  assert.equal(history.session.startEarlier(), true)
  await first.promise
  assert.deepEqual(turns(), ['near', 'current'])
  second.resolve()
  await finished.promise
  assert.deepEqual(turns(), ['far', 'near', 'current'])
})

test('手动读取接续滚动预读时，预读失败仍能从相同游标继续', { timeout: 1000 }, async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const first = Promise.withResolvers()
  const loaded = Promise.withResolvers()
  let calls = 0
  globalThis.fetch = async () => {
    if (!calls++) return first.promise
    return new Response(`data: ${JSON.stringify({ page: { data: [turn('older', 'completed', [])] }, done: true })}\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } })
  }
  t.after(history.events.subscribe(() => {
    if (history.events.getSnapshot().entries.some(({ event }) => event.data.codexTurnId === 'older')) loaded.resolve()
  }))
  await source().onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live',
    preferences: { openTurns: 15, manualTurns: 15, prefetch: false },
    page: { data: [turn('current', 'completed', [])], nextCursor: 'older' } }) })
  const automatic = history.session.loadOlder({ deferConsumption: true })
  await Promise.resolve()
  assert.equal(history.session.startEarlier(), true)
  first.resolve(new Response('暂时不可用', { status: 503 }))
  await automatic
  await loaded.promise
  assert.equal(calls, 2)
})

test('stock window appends native tail changes, prepends older history, and keeps both during reconnect', async t => {
  const currentSource = mockTransport(t)
  const received = []
  let dispose
  const reading = []
  const history = createCodexHistory({ effect(callback) { dispose = callback() } }, { id: 'thread' }, {
    setStatus: (...update) => received.push(update),
    setReadState: (...update) => reading.push(update),
    seedReadState: (...update) => reading.push(update),
    applyUnread: update => reading.push(update),
  })
  const source = currentSource()
  const emit = frame => source.onmessage({ data: JSON.stringify(frame) })
  assert.equal(source.threadId, 'thread')

  const active = { type: 'active', activeFlags: [] }
  const readState = { firstUnread: null, revision: 'one' }
  await emit({ type: 'snapshot', page: { data: [turn('new', 'inProgress', [ask])], nextCursor: 'older' }, status: active, readState, mode: 'live' })
  await history.ready
  assert.deepEqual(received, [['thread', active]])
  const unread = { type: 'unread', replace: true, added: ['background'], removed: [] }
  await emit(unread)
  await emit({ type: 'notification', notification: { method: 'thread/readState/changed', params: { threadId: 'background', readState } } })
  assert.deepEqual(reading, [['thread', readState], unread, ['background', readState]])
  const initial = history.events.getSnapshot()
  assert.equal(history.session.getSnapshot().running, true)
  assert.equal(initial.change.kind, 'replace')

  await emit({ type: 'change', turn: { id: 'new', status: 'inProgress' }, items: [answer] })
  const appended = history.events.getSnapshot()
  assert.equal(appended.change.kind, 'append')
  assert.equal(appended.change.entries[0].event.data.message.id, 'answer')
  assert.strictEqual(appended.entries[0], initial.entries[0])

  const corrected = { ...answer, text: 'corrected reply' }
  await emit({ type: 'change', turn: { id: 'new', status: 'inProgress' }, items: [corrected] })
  const edited = history.events.getSnapshot()
  assert.equal(edited.change.kind, 'replace')
  assert.strictEqual(edited.entries[0], initial.entries[0])
  assert.equal(edited.entries.at(-1).event.data.message.content[0].text, corrected.text)

  const old = turn('old', 'completed', [{ ...ask, id: 'old-ask' }])
  globalThis.fetch = async url => {
    assert.equal(url.searchParams.get('cursor'), 'older')
    return Response.json({ data: [old], nextCursor: null })
  }
  await history.session.loadOlder()
  const expanded = history.events.getSnapshot()
  assert.equal(expanded.change.kind, 'prepend')
  assert.equal(expanded.entries[0].event.data.codexTurnId, 'old')
  assert.strictEqual(expanded.entries.at(-1), edited.entries.at(-1))

  const notification = { method: 'thread/status/changed', params: { threadId: 'thread', status: { type: 'active', activeFlags: ['waitingOnApproval'] } } }
  await emit({ type: 'notification', notification })
  await emit({ type: 'notification', notification: { ...notification, params: { ...notification.params, threadId: 'background' } } })
  assert.deepEqual(received, [['thread', active], ['thread', notification.params.status], ['background', notification.params.status]])
  assert.deepEqual(history.session.getSnapshot().live.status.activeFlags, ['waitingOnApproval'])
  await source.onerror()
  assert.equal(history.session.getSnapshot().running, false)
  assert.equal(history.session.getSnapshot().live.mode, 'disconnected')

  await emit({ type: 'snapshot', page: { data: [turn('new', 'completed', [ask, corrected])], nextCursor: 'stale-cursor' }, status: { type: 'idle' }, mode: 'live' })
  const reconnected = history.events.getSnapshot()
  assert.deepEqual(received.at(-1), ['thread', { type: 'idle' }])
  assert.equal(reconnected.change.kind, 'append')
  assert.strictEqual(reconnected.entries[0], expanded.entries[0])
  assert.equal(reconnected.hasMore, false)
  assert.equal(history.session.getSnapshot().live.lastTurnStatus, 'completed')
  dispose()
  assert.equal(source.closed, true)
})

test('长轮次逐条接收工具结果时只转换新增条目', async t => {
  const source = mockTransport(t)
  const stringify = JSON.stringify
  let projected = 0
  let compared = 0
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.auditToolOrdinal !== undefined) projected++
    if (value?.type === 'event') compared++
    return stringify(value, ...args)
  })

  const measurements = []
  const cases = [100, 200, 400].map(count => ({ count, withCancellation: false }))
  cases.push({ count: 400, withCancellation: true }, { count: 400, withCancellation: true, untimed: true })
  for (const { count, withCancellation, untimed = false } of cases) {
    const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
    const emit = frame => source().onmessage({ data: stringify(frame) })
    const head = turn('head', 'inProgress', [ask])
    const older = turn('older', 'completed', [{ ...answer, id: 'earlier-answer' }])
    await emit({ type: 'snapshot', page: { data: [head, older], nextCursor: null }, mode: 'live' })
    const facts = { type: 'rollout-facts', cancelledToolCalls: [{ turnId: head.id, id: 'cancelled', name: 'exec',
      input: 'pwd', output: 'aborted by user', completedAtMs: 100_020 }] }
    if (withCancellation) await emit(facts)
    const initial = events.getSnapshot()
    projected = 0
    compared = 0
    for (let index = 0; index < count; index++) {
      if (withCancellation && index === 10) await emit(facts)
      await emit({ type: 'change', turn: { id: head.id }, items: [{
        type: 'dynamicToolCall', id: `tool-${index}`, status: 'completed', tool: 'test-tool',
        arguments: { auditToolOrdinal: index }, output: `output-${index}`,
        ...(withCancellation && !untimed && { completedAtMs: 100_030 + index }),
      }] })
    }
    const current = events.getSnapshot()
    assert.equal(current.change.kind, 'append')
    assert.equal(initial.entries.at(-1).event.type, withCancellation ? 'tool/result' : 'user/message')
    assert.deepEqual(current.change.entries.map(entry => entry.event.type), ['tool/call', 'tool/result'])
    assert.strictEqual(current.entries[initial.entries.length - 1], initial.entries.at(-1))
    assert.equal(current.entries.length, initial.entries.length + count * 2)
    assert.strictEqual(current.entries[0], initial.entries[0])
    assert.equal(current.entries.at(-1).event.data.message.content[0].text, `output-${count - 1}`)
    measurements.push({ count, withCancellation, untimed, projected, compared })
  }
  t.diagnostic(JSON.stringify(measurements))
  for (const { count, projected, compared } of measurements) {
    assert.equal(projected, count, '原生工具参数只在首次转换该条目时序列化')
    assert.equal(compared, 0, '纯追加不需要序列化历史事件来比较内容')
  }
})

// 加载依赖包的原生组件，复用测试的快照 Store，无需启动浏览器。
async function loadDshAssembly(sources) {
  const modules = Object.entries(sources).map(([source, names]) =>
    `export { ${names} } from ${JSON.stringify(fileURLToPath(import.meta.resolve('@deepseek-ai/' + source)))}`)
  const { outputFiles } = await build({
    stdin: { contents: [`export { Context } from '@deepseek-ai/cordis'`, ...modules].join('\n'), resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{ name: 'snapshot-store', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({ path: storeModule, external: true }))
    } }],
  })
  const bundle = outputFiles[0].text + '\n//# sourceURL=dsh-assembly-test.mjs'
  return import(`data:text/javascript;base64,${Buffer.from(bundle).toString('base64')}`)
}

test('DSH 工具行在折叠时显示图片路径和请求的休眠时长，完成后不回显原始条目', async () => {
  const { toolDefinition, toolRowModel } = await loadDshAssembly({
    'dsh-client-ui-chat/src/client/conversation-nodes/tool.ts': 'toolDefinition',
    'dsh-client-ui-tool/src/client/tool/models/tool-call-model.ts': 'toolRowModel',
  })
  const current = turn('tools', 'completed', [
    { id: 'image', type: 'imageView', path: '.runtime/zh-project.png', startedAtMs: 100_020, completedAtMs: 100_020 },
    { id: 'sleep', type: 'sleep', durationMs: 30_000, startedAtMs: 100_030, completedAtMs: 130_033 },
    { id: 'short', type: 'sleep', durationMs: 250 },
  ])
  const entries = projectCodexTurns([current], { turnWorkingDirectories: { tools: '/repo' } })
  const rows = []
  let state
  for (const { event } of entries) {
    const match = toolDefinition.match(event)
    if (!match) continue
    if (match.role === 'start') state = toolDefinition.start({}, { event })
    else {
      state = toolDefinition.update({ state }, { event })
      const { root } = state
      rows.push(toolRowModel(root.name, root, '/repo'))
    }
  }
  assert.deepEqual(rows.map(row => [row.titleKey, row.summary, row.output]), [
    ['tool.title.readImage', '.runtime/zh-project.png', null],
    ['tool.title.generic', 'sleep · 30 s', null],
    ['tool.title.generic', 'sleep · 250 ms', null],
  ])
  assert.equal(rows[0].filePath, '/repo/.runtime/zh-project.png')
  assert.equal(JSON.parse(rows[1].bodyRaw).durationMs, 30_000)
})

test('agy 折叠行展示实际工具和对象，保留参数、接收方、文件位置与原生错误', () => {
  const native = () => null
  const slots = ['read', 'send_message', 'job_output', 'job_kill'].map(key => ({ options: { key }, component: native, inject: () => ({}) }))
  const labels = new Map()
  installAntigravityToolRows({
    effect: install => install(), on: () => () => {},
    slots: { entries: () => slots, inject: (_, install) => install(),
      register: (options, component) => slots.push({ options, component }) },
    locale: { register: (name, copy) => labels.set(name, copy.zh),
      bind: name => (key, values) => labels.get(name)[key].replace(/\{(\w+)\}/g, (_, field) => values[field]) },
  })
  const state = { acpCapabilities: { antigravity: true }, agyToolLabels: { parentId: 'root', jobs: { 'one/task-2': 'Build bundle' } } }
  function row(name, rawInput, rawOutput, status = 'completed') {
    const update = { sessionUpdate: 'tool_call', toolCallId: 'id', name, title: name, rawInput, rawOutput, status }
    const project = createAcpEventProjector('custom', '/work', state.acpCapabilities)
    const entries = project([{ kind: 'update', time: 1, update }], 0, 'running', new Map(), [])
    let node
    for (const { event } of entries) {
      const match = toolDefinition.match(event)
      if (match) node = match.role === 'start' ? toolDefinition.start({}, { event }) : toolDefinition.update({ state: node }, { event })
    }
    const block = node.root
    return slots.find(slot => slot.options.key === block.name).component({
      block, toolName: block.name, phase: block.kind ? 'result' : 'start', cwd: '/work',
      t: key => key, useSession: select => select(state), useContextMenu: () => ({ getTriggerProps: () => ({}) }),
    })
  }
  const mcp = { ServerName: 'nocturne-memory', ToolName: 'read_memory', Arguments: { uri: 'system://boot' } }
  for (const status of ['in_progress', 'completed']) {
    const { props } = row('call_mcp_tool', mcp, 'ok', status)
    assert.equal(props.summary, 'read_memory · system://boot')
    assert.deepEqual(JSON.parse(props.bodyRaw), mcp)
  }
  assert.equal(row('call_mcp_tool', { ...mcp, ToolName: 'search_files', Arguments: { sort: 'date', exactName: 'test.png' } }).props.summary,
    'search_files · test.png')
  assert.equal(row('call_mcp_tool', { ...mcp, ToolName: 'search_files', Arguments: { extensions: ['png', 'jpg'] } }).props.summary,
    'search_files · png, jpg')
  assert.equal(row('call_mcp_tool', { ...mcp, ToolName: 'bash', Arguments: { token: 'secret' } }).props.summary, 'bash · nocturne-memory')
  assert.equal(row('call_mcp_tool', mcp, 'Encountered error in step execution: failed lookup', 'failed').props.errorSummary, 'failed lookup')
  const job = { TaskId: 'one/task-2', Action: 'status' }
  const task = row('manage_task', job, 'Task: one/task-2\nStatus: RUNNING\nLog: log')
  assert.equal(task.props.summary, 'Build bundle · 运行中')
  assert.equal(JSON.parse(task.props.bodyRaw).job_id, job.TaskId)
  assert.equal(row('manage_task', job, 'Task: other\nStatus: RUNNING').props.summary, 'Build bundle')
  assert.equal(row('manage_task', { ...job, Action: 'kill' }, 'Task "one/task-2" cancelled.').props.summary, 'Build bundle')
  const message = row('send_message', { Recipient: 'root', Message: '第一行\n第二行' }, 'ok')
  assert.equal(message.props.summary, '主代理 · 第一行')
  assert.deepEqual(JSON.parse(message.props.bodyRaw), { target: 'root', message: '第一行\n第二行' })
  const range = row('read_file', { Path: 'example' }, 'Showing lines 2-3 of 5\n2: a\n3: b')
  const file = range.type(range.props)
  assert.equal(file.props.summary, 'example')
  assert.equal(file.props.summarySuffix, '2–3 行')
  assert.equal(file.props.filePath, '/work/example')
  assert.equal(file.props.filePathLine, 2)
  const preview = 'Showing lines 2-47 of 100\n2: first\n<truncated 3000 bytes>\n47: last'
  const partial = row('read_file', { Path: 'example' }, preview)
  const truncated = partial.type(partial.props)
  assert.equal(truncated.props.summarySuffix, '2–47 行')
  assert.equal(truncated.props.filePathLine, 2)
  assert.equal(truncated.props.read, null)
  assert.equal(truncated.props.output, preview)
  assert.equal(row('read_file', { Path: 'example' }, 'Showing lines 1-1 of 1\n1: a').type, native)
  state.acpCapabilities = {}
  assert.equal(row('send_message', { target: 'root', message: 'hi' }, 'ok').type, native)
  assert.notEqual(row('call_mcp_tool', mcp, 'ok').props.summary, 'read_memory · system://boot')
})

test('DSH 基座用独立会话来源列出、打开、显示消息和发送', async t => {
  const { Context, UiWorkspaceService, deriveGroups, UiConversation, ConversationController, ComposerBlockRegistry,
    MutableSessionEventSource, registerMessageConversationNode, registerChatConversationView } = await loadDshAssembly({
    'dsh-client-ui-workspace/src/client/navigation.ts': 'UiWorkspaceService',
    'dsh-client-ui-workspace/src/client/tree.ts': 'deriveGroups',
    'dsh-client-ui-conversation/src/client/conversation/assembly.ts': 'UiConversation',
    'dsh-client-ui-conversation/src/client/service.ts': 'ConversationController',
    'dsh-client-ui-conversation/src/client/input/blocks.ts': 'ComposerBlockRegistry',
    'dsh-api-session-controller/src/client/contract/events.ts': 'MutableSessionEventSource',
    'dsh-client-ui-chat/src/client/conversation-nodes/message.ts': 'registerMessageConversationNode',
    'dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts': 'registerChatConversationView',
  })
  const requests = t.mock.method(globalThis, 'fetch', url => { throw new Error(`意外的网络请求 ${url}`) })
  const retained = createSnapshotStore({ referenceCount: 0, retainedBy: {}, retainedFacets: {} })
  const root = new Context()
  const page = root.plugin(() => {})
  t.after(async () => {
    await page.dispose()
    assert.equal(retained.getSnapshot().referenceCount, 0)
  })
  await page
  const ctx = page.ctx
  const sessionId = 'fixture-session'
  const workspaceId = 'fixture-workspace'
  const cwd = '/fixture'
  const title = '独立来源会话'
  const createdAt = new Date(1000).toISOString()
  const list = createSnapshotStore({ phase: 'pending', ids: [sessionId], projectionsBySession: {},
    byId: { [sessionId]: { id: sessionId, title, displayTitle: title, cwd, blank: false, running: false,
      retainedBy: {}, updatedAt: 1000 } } })
  const workspaces = { list: createSnapshotStore({ phase: 'ready', state: 'idle', error: null,
    archivedSessionIds: [], pinnedSessionIds: [],
    items: [{ workspaceId, path: cwd, title: '夹具工作区', sessionIds: [sessionId], createdAt, updatedAt: createdAt }] }) }
  const eventSource = new MutableSessionEventSource()
  const requestId = 'fixture-request'
  const submissions = []
  const scopeId = Symbol('fixture session')
  const sessionCtx = ctx.extend({ [scopeId]: sessionId })
  const session = {
    sessionId,
    beginSubmission({ text, mode, attachments }) {
      submissions.push({ type: 'beginSubmission', sessionId: this.sessionId, text, mode, attachments })
      return { requestId, abandon: () => assert.fail('普通文本提交不应放弃回显') }
    },
    async prompt(content, mode, _signal, id) {
      submissions.push({ type: 'prompt', sessionId: this.sessionId, content, mode, requestId: id })
      return { ok: true, value: { accepted: true } }
    },
  }
  const binding = { sessionId, session, eventSource, ctx: sessionCtx }
  let current
  const sessions = {
    list,
    binding: id => current?.sessionId === id ? current : undefined,
    scopeOf: scope => scope[scopeId],
    retainInfo: () => retained,
    subagentAddress: () => undefined,
    retain(id, { source, facets }) {
      assert.equal(id, sessionId)
      current = binding
      retained.set({ referenceCount: 1, retainedBy: { [source]: 1 }, retainedFacets: { conversation: Number(facets.conversation) } })
      const release = () => {
        current = undefined
        retained.set({ referenceCount: 0, retainedBy: {}, retainedFacets: {} })
      }
      return { sessionId, binding, ready: Promise.resolve(binding), release, [Symbol.dispose]: release }
    },
  }

  provideSessionSource(ctx, { sessions, workspaces })
  const status = createSnapshotStore(new Map())
  ctx.provide('layout', { selectPanel() {} })
  ctx.provide('uiSession', { sessionStatus: status })
  const navigation = new UiWorkspaceService(ctx, {}, ctx.get('workspaces'), ctx.get('sessions'), {}, () => {}, createSnapshotStore(0))
  const conversation = new UiConversation(ctx, ctx.get('sessions'))
  registerMessageConversationNode(ctx)
  registerChatConversationView(ctx)
  new ConversationController(ctx, { blocks: new ComposerBlockRegistry(), maxConcurrentFileUploads: createSnapshotStore(undefined) })

  const workspaceSnapshot = ctx.get('workspaces').list.getSnapshot()
  const [group] = deriveGroups(ctx.get('sessions').list.getSnapshot(), workspaceSnapshot.items,
    { ...workspaceSnapshot, archivedFilter: 'default' }, status.getSnapshot(), { expandedGroups: [workspaceId] })
  assert.equal(group.label, '夹具工作区')
  const [row] = group.sessions
  assert.deepEqual([row.id, row.title], [sessionId, title])
  navigation.openSession(row.id)
  list.set({ ...list.getSnapshot(), phase: 'ready' })
  const opened = ctx.get('sessions').binding(row.id)
  assert.strictEqual(opened, binding)

  const chat = conversation.binding(row.id)
  chat.activate('chat')
  const message = { type: 'text', text: '来自夹具事件流' }
  eventSource.append({ type: 'event', event: { seq: 1, time: 1000,
    type: 'turn/start', data: { turn: 1 } } })
  eventSource.append({ type: 'event', event: { seq: 2, time: 1001,
    type: 'user/message', surfaceOp: 'append', data: { id: 'fixture-message', role: 'user', source: { kind: 'user' }, content: [message] } } })
  const view = chat.target('chat').getSnapshot()
  assert.deepEqual(view.order.map(key => view.nodes.get(key).data.content), [[message]])

  const input = '发回同一会话'
  const outcome = await opened.ctx.conversation.sendSession(opened.session, input, [], 'queue')
  assert.deepEqual(outcome, { kind: 'success' })
  assert.deepEqual(submissions, [
    { type: 'beginSubmission', sessionId, text: input, mode: 'queue', attachments: [] },
    { type: 'prompt', sessionId, content: [{ type: 'text', text: input }], mode: 'queue', requestId },
  ])
  assert.equal(requests.mock.callCount(), 0)
})

test('实时文字在真实 DSH 聊天中逐段出现，工具之后另起步骤，历史接手时只留一份', async t => {
  const { Context, UiConversation, registerAssistantConversationNode, registerChatConversationView } = await loadDshAssembly({
    'dsh-client-ui-conversation/src/client/conversation/assembly.ts': 'UiConversation',
    'dsh-client-ui-chat/src/client/conversation-nodes/assistant.ts': 'registerAssistantConversationNode',
    'dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts': 'registerChatConversationView',
  })
  const source = mockTransport(t)
  const ctx = new Context()
  const sessionId = 'thread'
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: sessionId })
  const retained = createSnapshotStore({ retainedFacets: { conversation: 1 } })
  t.after(() => retained.set({}))
  const owner = { ctx, sessionId, eventSource: events }
  const conversation = new UiConversation(ctx, { binding: () => owner, retainInfo: () => retained })
  registerAssistantConversationNode(ctx)
  registerChatConversationView(ctx)
  const chat = conversation.binding(sessionId)
  chat.activate('chat')
  const messages = () => {
    const view = chat.target('chat').getSnapshot()
    return view.order.map(key => {
      const { blocks, status, step } = view.nodes.get(key).data
      return [step, status, blocks[0].text]
    })
  }
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const current = turn('active', 'inProgress', [ask])
  const stream = (itemId, change) => emit({ type: 'assistant-text', turnId: current.id, itemId, startedAtMs: 100_100, ...change })
  const history = (items, status = 'inProgress') => emit({ type: 'change', turn: { id: current.id, status }, items })
  await emit({ type: 'snapshot', page: { data: [current] }, mode: 'live' })
  await stream('progress', { text: '正在' })
  assert.deepEqual(messages(), [[1, 'running', '正在']])
  const first = events.getSnapshot()
  await stream('progress', { delta: '核对' })
  assert.equal(events.getSnapshot().change.kind, 'append')
  assert.equal(first.entries.at(-1).event.data.chunk.text, '正在')
  assert.deepEqual(messages(), [[1, 'running', '正在核对']])
  const progress = { ...answer, id: 'progress', text: '核对完成', phase: 'commentary' }
  const tool = { id: 'cmd', type: 'dynamicToolCall', status: 'completed', output: 'ok' }
  await history([progress, tool])
  await stream('progress', { text: '迟到的完成事件' })
  await stream(answer.id, { text: '结' })
  await stream(answer.id, { delta: '论' })
  assert.deepEqual(messages(), [[1, 'settled', '核对完成'], [2, 'running', '结论']])
  await stream(answer.id, { text: '最终结论' })
  assert.deepEqual(messages().at(-1), [2, 'running', '最终结论'])
  const final = { ...answer, text: '最终结论', phase: 'final_answer' }
  await history([final], 'completed')
  assert.deepEqual(messages(), [[1, 'settled', '核对完成'], [2, 'settled', '最终结论']])
  const entries = events.getSnapshot().entries
  assert.deepEqual(entries, projectCodexTurns([turn(current.id, 'completed', [ask, progress, tool, final])],
    { firstSeq: entries[0].event.seq }))
})

test('浏览器完成标记分片到达时不闪现协议文本，普通冒号开头的消息正常续写', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const current = turn('active', 'inProgress', [ask])
  await emit({ type: 'snapshot', mode: 'live', page: { data: [current] } })
  const text = { type: 'assistant-text', turnId: current.id, startedAtMs: 100_100 }
  const preview = () => events.getSnapshot().entries.filter(e => e.type === 'transient').map(e => e.event.data.chunk.text).join('')
  const marker = '::browser-complete{title="检查完成"}'
  await emit({ ...text, itemId: 'browser', text: ':' })
  await emit({ ...text, itemId: 'browser', delta: marker.slice(1, -2) })
  assert.equal(preview(), '')
  await emit({ ...text, itemId: 'browser', delta: marker.slice(-2) })
  assert.equal(preview(), '')
  const settled = { type: 'agentMessage', id: 'browser', phase: 'commentary', text: marker }
  await emit({ type: 'change', turn: { id: current.id }, items: [settled] })
  const messages = events.getSnapshot().entries.filter(e => e.event.type === 'assistant/message')
  assert.deepEqual(messages.map(e => e.event.data.message.content[0].text), ['检查完成'])
  await emit({ ...text, itemId: 'ordinary', text: '::' })
  await emit({ ...text, itemId: 'ordinary', delta: 'other' })
  await emit({ ...text, itemId: 'ordinary', delta: ' 正文' })
  assert.equal(preview(), '::other 正文')
})

test('同轮插话撤掉被中断的实时文字，后续工具和新窗口都不再显示残句', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const current = turn('active', 'inProgress', [ask])
  await emit({ type: 'snapshot', mode: 'live', page: { data: [current] } })
  const frames = []
  const stream = createAssistantText([frame => frames.push(frame)])
  const send = (method, params) => stream.receive(method, { turnId: current.id, ...params })
  const preview = async () => {
    for (const frame of frames.splice(0)) await emit(frame)
    return events.getSnapshot().entries.filter(entry => entry.type === 'transient').map(entry => entry.event.data.chunk.text)
  }

  const interrupted = { ...answer, id: 'partial', text: '' }
  const steer = { ...ask, id: 'steer' }
  send('item/started', { item: interrupted, startedAtMs: 100_100 })
  send('item/agentMessage/delta', { itemId: interrupted.id, delta: '还没说完' })
  send('item/agentMessage/delta', { itemId: interrupted.id, delta: '的半句' })
  send('item/completed', { turnId: 'other', item: ask })
  assert.deepEqual(await preview(), ['还没说完'])

  // 插话打断生成时，原生流直接交付用户输入，没有旧助手消息的完成通知和历史条目。
  send('item/started', { item: steer })
  send('item/completed', { item: steer })
  send('item/agentMessage/delta', { itemId: interrupted.id, delta: '迟到的片段' })
  t.mock.timers.tick(50)
  await emit({ type: 'change', turn: { id: current.id }, items: [steer, { type: 'dynamicToolCall', id: 'cmd', status: 'completed' }] })
  assert.deepEqual(await preview(), [])
  send('item/started', { item: answer, startedAtMs: 101_000 })
  assert.deepEqual(await preview(), [answer.text])
  const replayed = []
  stream.replay(frame => replayed.push(frame.text))
  assert.deepEqual(replayed, [answer.text])
})

test('插话后重新加入时，原生流重放的旧半句不会挤到新回复和工具后面', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const steer = { ...ask, id: 'steer', startedAtMs: 100_200 }
  const tool = { type: 'dynamicToolCall', id: 'cmd', status: 'completed' }
  const current = turn('active', 'inProgress', [ask, steer, tool])
  const preview = { type: 'assistant-text', turnId: current.id }
  const partial = () => events.getSnapshot().entries.filter(e => e.type === 'transient').map(e => e.event.data.chunk.text)
  await emit({ type: 'snapshot', mode: 'live', page: { data: [current] } })
  // 0.179.0 在 thread/resume 后重放两条 item/started，保留各自原始起点，不重放中间的用户输入。
  await emit({ ...preview, itemId: 'old', startedAtMs: 100_100, text: '被打断的半句' })
  assert.deepEqual(partial(), [])
  await emit({ ...preview, itemId: answer.id, startedAtMs: 100_300, text: '新的' })
  await emit({ ...preview, itemId: answer.id, startedAtMs: 100_300, delta: '回复' })
  assert.deepEqual(partial(), ['新的', '回复'])
  await emit({ type: 'change', turn: { id: current.id }, items: [answer] })
  assert.deepEqual(partial(), [])
  const entries = events.getSnapshot().entries
  assert.deepEqual(entries, projectCodexTurns([{ ...current, items: [...current.items, answer] }], { firstSeq: entries[0].event.seq }))
})

test('实时文字能先于轮次到达，断线、回退和异常终态移除未确认预览', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const partial = () => events.getSnapshot().entries.filter(e => e.type === 'transient').map(e => e.event.data.chunk.text).join('')
  const preview = { type: 'assistant-text', turnId: 'active', itemId: 'answer', startedAtMs: 100_100 }
  const current = turn('active', 'inProgress', [ask])
  const snapshot = { type: 'snapshot', mode: 'live', page: { data: [current] } }
  await emit({ ...snapshot, page: { data: [] } })
  await emit({ ...preview, text: '开头' })
  await emit({ ...preview, delta: '中间' })
  await emit({ type: 'change', turn: current, items: [ask] })
  assert.equal(partial(), '开头中间')
  await source().onerror()
  assert.equal(partial(), '')
  await source().onopen()
  await emit(snapshot)
  await emit({ ...preview, delta: '无开头' })
  assert.equal(partial(), '')
  await emit({ ...preview, text: '新的开头' })
  assert.equal(partial(), '新的开头')
  await emit({ ...preview, text: '' })
  assert.equal(partial(), '')
  for (const status of ['interrupted', 'failed']) {
    await emit({ ...snapshot, replace: true })
    await emit({ ...preview, text: '部分' })
    await emit({ type: 'change', turn: { id: current.id, status }, items: [] })
    await emit({ ...preview, text: '迟到' })
    assert.equal(partial(), '')
  }
  await emit({ ...snapshot, replace: true })
  await emit({ ...preview, text: '回退前' })
  await emit({ ...snapshot, replace: true })
  assert.equal(partial(), '')
})

test('切走后实时文字不写入最近会话缓存，重新打开只采用新连接的前缀', async t => {
  const source = mockTransport(t)
  const retention = createSnapshotStore({ connectionCount: 1 })
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' }, undefined, retention)
  await Promise.resolve()
  const snapshot = { data: JSON.stringify({ type: 'snapshot', mode: 'live', page: { data: [turn('active', 'inProgress', [ask])] } }) }
  const text = value => ({ data: JSON.stringify({ type: 'assistant-text', itemId: 'reply', turnId: 'active', text: value, startedAtMs: 101_000 }) })
  const previous = source()
  await previous.onmessage(snapshot)
  const before = events.getSnapshot().entries
  await previous.onmessage(text('旧开头'))
  assert.equal(events.getSnapshot().entries.at(-1).event.data.chunk.text, '旧开头')
  retention.set({ connectionCount: 0 })
  await previous.onmessage(text('迟到的回答'))
  assert.deepEqual(events.getSnapshot().entries, before)
  retention.set({ connectionCount: 1 })
  await source().onmessage(snapshot)
  await source().onmessage(text('新开头'))
  await previous.onmessage(text('已失效'))
  assert.equal(events.getSnapshot().entries.at(-1).event.data.chunk.text, '新开头')
})

test('取消补录后的无时间戳条目增量进入实际 DSH 组装器', async t => {
  const { Context, UiConversation, ConversationNodeAssembler } = await loadDshAssembly({
    'dsh-client-ui-conversation/src/client/conversation/assembly.ts': 'UiConversation',
    'dsh-client-ui-conversation/src/client/conversation/assembler.ts': 'ConversationNodeAssembler',
  })
  const source = mockTransport(t)
  const { replaceWindow, append } = ConversationNodeAssembler.prototype
  let replayed = 0
  let appended = 0
  t.mock.method(ConversationNodeAssembler.prototype, 'replaceWindow', function(entries, hasMore) {
    replayed += entries.length
    return replaceWindow.call(this, entries, hasMore)
  })
  t.mock.method(ConversationNodeAssembler.prototype, 'append', function(entry) {
    appended++
    return append.call(this, entry)
  })

  const measurements = []
  for (const timed of [false, true]) {
    for (const count of [100, 200, 400]) {
      const ctx = new Context()
      const sessionId = 'thread'
      const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: sessionId })
      const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
      const head = turn('current', 'inProgress', [ask])
      const cancelled = { turnId: head.id, id: 'cancelled', name: 'exec', input: 'pwd', output: 'aborted by user', completedAtMs: 100_020 }
      await emit({ type: 'snapshot', page: { data: [head] }, mode: 'live' })
      await emit({ type: 'rollout-facts', cancelledToolCalls: [cancelled] })
      const initial = events.getSnapshot().entries
      const owner = { ctx, sessionId, eventSource: events }
      const retained = createSnapshotStore({ retainedFacets: { conversation: 1 } })
      t.after(() => retained.set({}))
      const conversation = new UiConversation(ctx, { binding: () => owner, retainInfo: () => retained })
      const binding = conversation.binding(sessionId)
      assert.equal(binding.openTurn.getSnapshot(), initial[0].event.data.turn)
      replayed = 0
      appended = 0
      for (let index = 0; index < count; index++) {
        await emit({ type: 'change', turn: { id: head.id }, items: [{ id: `tool-${index}`, type: 'dynamicToolCall',
          status: 'completed', output: `${index}`, ...(timed && { completedAtMs: 100_030 + index }) }] })
      }
      measurements.push({ timed, count, replayed, appended })
    }
  }
  t.diagnostic(JSON.stringify(measurements))
  for (const { timed, count, replayed, appended } of measurements) {
    assert.equal(replayed, 0, `${count} 条工具结果（时间戳 ${timed}）无需重放已加载窗口`)
    assert.equal(appended, count * 2)
  }
})

test('取消补录随条目时间移动，并在同 ID 的原生命令到达时合并', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const turnId = 'active'
  const cancelled = { turnId, id: 'early', name: 'exec', input: 'pwd', output: 'aborted by user', completedAtMs: 100_020 }
  const unchanged = { ...cancelled, id: 'unchanged', completedAtMs: 100_010 }
  const trailing = { ...cancelled, id: 'late', completedAtMs: 100_080 }
  const anchor = { id: 'anchor', type: 'dynamicToolCall', status: 'completed', output: 'anchor',
    arguments: { auditAnchor: true }, completedAtMs: 100_050 }
  const untimed = { id: 'untimed', type: 'dynamicToolCall', status: 'completed', output: 'untimed' }
  const snapshot = () => events.getSnapshot()
  const results = () => snapshot().entries.filter(({ event }) => event.type === 'tool/result')
  const ids = () => results().map(({ event }) => event.data.message.id)
  const change = item => emit({ type: 'change', turn: { id: turnId }, items: [item] })
  await emit({ type: 'snapshot', page: { data: [turn(turnId, 'inProgress', [ask, anchor])] }, mode: 'live' })
  await emit({ type: 'rollout-facts', cancelledToolCalls: [trailing, cancelled, unchanged] })
  assert.deepEqual(ids(), ['codex:cancelled:unchanged', 'codex:cancelled:early', 'anchor', 'codex:cancelled:late'])
  const [, early, anchored, late] = results()

  await change(untimed)
  assert.equal(snapshot().change.kind, 'append')
  assert.deepEqual(ids(), ['codex:cancelled:unchanged', 'codex:cancelled:early', 'anchor', 'codex:cancelled:late', 'untimed'])
  assert.strictEqual(results()[1], early)
  assert.strictEqual(results()[2], anchored)
  assert.strictEqual(results()[3], late)
  const first = snapshot().entries[0].event
  assert.deepEqual(snapshot().entries, projectCodexTurns([turn(turnId, 'inProgress', [ask, anchor, untimed])], {
    firstSeq: first.seq, beforeTurn: first.data.turn + 1,
    cancelledToolCalls: new Map([[turnId, [trailing, cancelled, unchanged]]]),
  }))

  const command = { id: cancelled.id, type: 'commandExecution', command: 'pwd', status: 'inProgress', aggregatedOutput: '/workspace' }
  await change(command)
  assert.deepEqual(ids(), ['codex:cancelled:unchanged', 'anchor', 'untimed', 'early', 'codex:cancelled:late'])
  assert.match(results()[3].event.data.message.content[0].text, /\/workspace\naborted by user/)

  await change({ ...command, status: 'completed', completedAtMs: 100_100, exitCode: 0 })
  assert.deepEqual(ids(), ['codex:cancelled:unchanged', 'anchor', 'untimed', 'codex:cancelled:late', 'early'])
  assert.equal(results().at(-1).event.data.message.content[0].text, '/workspace')

  let anchorProjections = 0
  const stringify = JSON.stringify
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.auditAnchor) anchorProjections++
    return stringify(value, ...args)
  })
  await change({ ...command, id: trailing.id })
  assert.equal(anchorProjections, 0, '轮尾补录合并时保留前面的工具结果')
  assert.deepEqual(ids(), ['codex:cancelled:unchanged', 'anchor', 'untimed', 'early', 'late'])

  await emit({ type: 'rollout-facts', cancelledToolCalls: [] })
  assert.deepEqual(ids(), ['anchor', 'untimed', 'early'])
  await change({ ...anchor, id: 'after-clear', completedAtMs: 100_150 })
  assert.equal(snapshot().change.kind, 'append')
  assert.deepEqual(ids(), ['anchor', 'untimed', 'early', 'after-clear'])
})

test('增量改写时间、目标提示和压缩完成后的事件与整轮回放一致', async t => {
  const source = mockTransport(t)
  const { events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const id = 'active-turn'
  const compaction = { id: 'compaction', type: 'contextCompaction' }
  const command = { id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'inProgress', startedAtMs: 120_000 }
  const goalInputs = { [id]: { objective: '构建报告', time: 99_999 } }
  const goal = { ...ask, id: 'goal-message', content: [{ type: 'text', text: '/goal 构建报告' }] }
  const change = (items, metadata) => emit({ type: 'change', turn: { id, ...metadata }, items })
  await emit({ type: 'snapshot', mode: 'live', page: { data: [{ id, status: 'inProgress', items: [ask] }] } })
  const first = events.getSnapshot().entries[0].event
  function assertReplay(items, metadata) {
    const expected = projectCodexTurns([{ id, status: 'inProgress', items, ...metadata }], {
      firstSeq: first.seq, beforeTurn: first.data.turn + 1, goalInputs,
    })
    assert.deepEqual(events.getSnapshot().entries, expected)
  }
  await emit({ type: 'rollout-facts', goalInputs })
  await change([compaction, command])
  assertReplay([ask, compaction, command])

  const completed = { ...command, status: 'completed', completedAtMs: 121_000, exitCode: 0, aggregatedOutput: '/work' }
  await change([completed, goal, answer])
  assertReplay([ask, compaction, completed, goal, answer])
  const corrected = { ...answer, text: '修订后的回复' }
  await change([corrected])
  assertReplay([ask, compaction, completed, goal, corrected])

  const end = { status: 'completed', completedAt: 130 }
  await change([], end)
  assertReplay([ask, compaction, completed, goal, corrected], end)
  assert.equal(events.getSnapshot().change.kind, 'replace')
})

test('委派在分页、增量更新和重连后各出现一次，不挤占用户输入或插话身份', async t => {
  const source = mockTransport(t)
  const slots = { entries: () => [{ options: { id: 'context-modal' } }] }
  const { events, session } = createCodexHistory({ slots, effect: install => t.after(install()) }, { id: 'target' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const create = { type: 'functionCallOutput', id: 'create', name: 'create_thread', namespace: 'codex_tui',
    output: delegatedPrompt('source', '新任务') }
  const followup = { ...create, id: 'send', name: 'send_message_to_thread', namespace: 'dsh_codex_tasks',
    output: delegatedPrompt('source', '新一轮补充') }
  const older = turn('old', 'completed', [create])
  const active = turn('active', 'inProgress', [followup])
  const snapshot = (data, nextCursor) => emit({ type: 'snapshot', mode: 'live', page: { nextCursor, data } })
  await snapshot([active], 'older')
  const items = [ask, answer, { ...ask, id: 'steer' }]
  await emit({ type: 'change', turn: { id: 'active' }, items: [followup, ...items] })
  globalThis.fetch = async () => Response.json({ data: [older], nextCursor: null })
  await session.loadOlder()
  function check() {
    const entries = events.getSnapshot().entries.map(({ event }) => event)
    const messages = entries.filter(event => event.type === 'user/message')
    assert.deepEqual(messages.map(({ data }) => [data.id, data.source.kind]), [
      ['create', 'agent-message'], ['send', 'agent-message'], ['ask', 'user'], ['steer', 'user'],
    ])
    assert.equal(entries.some(event => event.type.startsWith('tool/')), false)
    assert.deepEqual(entries.filter(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length)
      .map(({ data }) => [data.target, data.inserted[0].id]), [['next-turn', 'create'], ['next-turn', 'send'], ['next-step', 'steer']])
    assert.equal(session.projections.faceOf('contextTimeline').getSnapshot().humanInputs, 2)
  }
  check()
  await source().onopen()
  await snapshot([{ ...active, items: [followup, ...items] }, older], null)
  check()
})

test('Agent 通信按活动和收件时间合并，分页、原生调用迟到和重连不产生重复或用户插话', async t => {
  const source = mockTransport(t)
  const slots = { entries: () => [{ options: { id: 'context-modal' } }] }
  const { events, session } = createCodexHistory({ slots, effect: install => t.after(install()) }, { id: 'root' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const sent = { send: { tool: 'sendMessage', encrypted: true }, failed: { tool: 'followupTask', text: '未发送' } }
  const received = {
    n: { id: 'n', author: '/root/a', kind: 'MESSAGE', encrypted: true, completedAtMs: 100_010 },
    r: { id: 'r', author: '/root/a', kind: 'FINAL_ANSWER', text: '结果', completedAtMs: 100_030 },
  }
  const frame = { type: 'rollout-facts', turnAgentMessages: {
    active: { received, sent }, old: { received: { t: { id: 't', kind: 'NEW_TASK', author: '/root', encrypted: true, completedAtMs: 99000 } } },
  } }
  const current = () => events.getSnapshot().entries.map(({ event }) => event)
  const inputs = () => current().filter(event => event.type === 'user/message').map(event => event.data)
  const calls = () => current().filter(event => event.type === 'tool/call').map(event => event.data)
  await emit({ type: 'snapshot', mode: 'live', page: { nextCursor: 'older', data: [turn('active', 'inProgress', [ask])] } })
  await emit(frame)
  assert.equal(calls().length, 0)
  const activity = { id: 'send', type: 'subAgentActivity', kind: 'interacted', agentPath: '/root/a', agentThreadId: 'child', completedAtMs: 100_020 }
  await emit({ type: 'change', turn: { id: 'active' }, items: [activity, { ...answer, completedAtMs: 100_040 }] })
  await emit({ type: 'rollout-facts', turnModelCalls: { active: [{ index: 0, tools: [{ id: 'send' }] }] } })
  assert.equal(session.projections.faceOf('codexModelCalls').getSnapshot().get('active').get('send').number, 1)
  await emit(frame)
  assert.deepEqual(current().filter(event => ['user/message', 'tool/call', 'assistant/message'].includes(event.type))
    .map(({ data }) => data.id ?? data.callId ?? data.message.id), ['ask', 'n', 'send', 'r', 'answer'])
  assert.equal(current().some(event => event.type === 'agent/inbox/spliced'), false)
  assert.equal(session.projections.faceOf('contextTimeline').getSnapshot().humanInputs, 1)
  assert.equal(calls()[0].name, 'send_message')
  assert.deepEqual(JSON.parse(calls()[0].arguments), { target: '/root/a', message: '正文已加密' })
  assert.deepEqual(inputs()[1].source, { kind: 'agent-message', form: 'relay', senderSessionId: '/root/a' })
  assert.match(inputs()[2].content[0].text, /最终答复.*结果/s)
  globalThis.fetch = async () => Response.json({ data: [turn('old', 'completed', [])], nextCursor: null })
  await session.loadOlder()
  assert.deepEqual(inputs().map(row => row.id), ['t', 'ask', 'n', 'r'])
  assert.match(inputs()[0].content[0].text, /任务指派.*正文已加密/s)
  await emit({ type: 'change', turn: { id: 'active' }, items: [
    { id: 'send', type: 'collabAgentToolCall', tool: 'sendMessage', status: 'completed', receiverThreadIds: ['child'],
      prompt: '补充说明', completedAtMs: 100_020 },
  ] })
  assert.deepEqual(calls().map(call => JSON.parse(call.arguments).message), ['补充说明'])
  await source().onopen()
  assert.deepEqual(inputs().map(row => row.id), ['ask'])
  await emit(frame)
  assert.deepEqual(inputs().map(row => row.id), ['t', 'ask', 'n', 'r'])
  await emit({ type: 'rollout-facts', turnAgentMessages: { active: null } })
  assert.deepEqual(inputs().map(row => row.id), ['t', 'ask'])
})

test('实时活动与历史回放共享子智能体状态，重复条目保留原顺序和事件身份', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'root' })
  const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
  const active = { type: 'active', activeFlags: [] }
  const started = { id: 'spawn', type: 'subAgentActivity', kind: 'started', agentPath: '/root/review',
    agentThreadId: 'child', completedAtMs: 100_100 }
  const interrupted = { ...started, id: 'interruption', kind: 'interrupted', completedAtMs: 100_200 }
  const completed = { ...started, id: 'completion', kind: 'completed', agentPath: '/root/reviewer', completedAtMs: 100_300 }
  const activities = () => history.events.getSnapshot().entries.map(({ event }) => event)
    .filter(event => event.type === 'codex/subagent-activity')
  await emit({ type: 'snapshot', page: { data: [turn('current', 'inProgress', [ask, started])] }, status: active, mode: 'live' })
  assert.deepEqual(activities().map(event => event.data.kind), ['started'])
  await emit({ type: 'change', turn: { id: 'current', status: 'inProgress' }, items: [
    { ...started, id: 'interacted', kind: 'interacted' }, interrupted, completed,
  ] })
  const streamed = activities()
  await emit({ type: 'snapshot', page: { data: [turn('current', 'completed', [
    ask, started, { ...started, id: 'interacted', kind: 'interacted' }, interrupted, completed, answer,
  ])] }, status: { type: 'idle' }, mode: 'live' })
  assert.deepEqual(activities().map(({ time, data }) => [data.kind, data.agentThreadId, data.agentPath, time]), [
    ['started', 'child', '/root/review', 100_100],
    ['interrupted', 'child', '/root/review', 100_200],
    ['completed', 'child', '/root/reviewer', 100_300],
  ])
  assert.strictEqual(activities().at(-1), streamed.at(-1))
  assert.equal(history.events.getSnapshot().entries.some(({ event }) => event.type === 'tool/call'), false)
})

test('exec 筛选保留聊天和完整目录，隐藏迟到的搜索结果和实时会话', async t => {
  const source = mockTransport(t)
  const task = { id: 'task', source: 'exec', cwd: '/project', updatedAt: 20 }
  const normal = { id: 'normal', source: 'vscode', cwd: '/project', updatedAt: 10 }
  const archived = { ...task, id: 'old', archived: true, updatedAt: 5 }
  const pending = Promise.withResolvers()
  const searches = []
  globalThis.fetch = async url => {
    if (url.pathname.endsWith('/search')) {
      searches.push([url.searchParams.get('includeExec'), url.searchParams.get('archived')])
      return url.searchParams.has('includeExec') ? pending.promise : Response.json({ data: [] })
    }
    return Response.json({ projects: [], threads: url.pathname.endsWith('/archived') ? [archived] : [task, normal],
      workspacePaths: {}, complete: true })
  }
  const owner = new AbortController()
  t.after(() => owner.abort())
  const catalog = createHistoryCatalog(owner.signal)
  await new Promise(setImmediate)
  const opened = []
  const ctx = { slots: { subscribe() {} }, effect: install => t.after(install()),
    inject(_dependencies, install) { install({ ...ctx, uiWorkspace: { openSession: id => opened.push(id) } }) } }
  const { sessions, workspaces, start } = createCodexControllers(ctx, catalog)
  start()
  const rows = () => {
    const state = workspaces.list.getSnapshot()
    return workspaces.sidebarFilter.getSnapshot().filterRows(state.items, sessions.list.getSnapshot(), state)
  }
  assert.deepEqual(opened, ['normal'])
  assert.deepEqual(rows()[0].sessionIds, ['normal'])
  await catalog.search('word', owner.signal)
  catalog.showExec.set(true)
  assert.deepEqual(rows()[0].sessionIds, ['task', 'normal', 'old'])
  assert.deepEqual(workspaces.list.getSnapshot().archivedSessionIds, ['old'])
  catalog.select(task)
  const search = catalog.search('word', owner.signal, 'only')
  catalog.showExec.set(false)
  pending.resolve(Response.json({ data: [{ thread: { ...task, id: 'match' } }] }))
  await search
  await source().onmessage({ data: JSON.stringify({ type: 'thread', id: 'new', thread: { ...task, id: 'new', cwd: '/new' } }) })
  assert.deepEqual(searches, [[null, null], ['1', '1']])
  assert.deepEqual(rows().map(row => row.sessionIds), [['normal']])
  assert.equal(catalog.store.getSnapshot().selected.id, task.id)
  assert.deepEqual(opened, ['normal'])
  catalog.showExec.set(true)
  assert.deepEqual(rows().flatMap(row => row.sessionIds).sort(), ['match', 'new', 'normal', 'old', 'task'])
})

test('目录和会话重放相同状态与未读清单时不重复通知，等待标记仍即时显示', async t => {
  mockTransport(t)
  const active = { type: 'active', activeFlags: [] }
  const thread = { id: 'running', status: active }
  globalThis.fetch = async url => Response.json({
    projects: [], threads: url.pathname.endsWith('/archived') ? [] : [thread], workspacePaths: {}, complete: true,
  })
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const catalog = createHistoryCatalog(lifetime.signal)
  await new Promise(setImmediate)
  const changed = t.mock.fn()
  t.after(catalog.store.subscribe(changed))
  catalog.setStatus(thread.id, { ...active })
  catalog.applyUnread({ replace: true, added: [], removed: [] })
  assert.equal(changed.mock.callCount(), 0)
  catalog.applyUnread({ added: [thread.id], removed: [] })
  catalog.applyUnread({ added: [thread.id], removed: [] })
  catalog.setStatus(thread.id, { ...active, activeFlags: ['waitingOnApproval'] })
  assert.equal(changed.mock.callCount(), 2)
  assert.deepEqual(catalog.store.getSnapshot().threads[0].status.activeFlags, ['waitingOnApproval'])
})

test('项目归属通知早于归档清单时保留归档状态，显式取消归档仍生效', async t => {
  const source = mockTransport(t)
  const archived = Promise.withResolvers()
  const thread = { id: 'archive', cwd: '/workspace', name: 'Archive' }
  globalThis.fetch = async url => {
    if (url.pathname.endsWith('/archived')) return archived.promise
    return Response.json({ projects: [], threads: [], workspacePaths: {}, complete: true })
  }
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const catalog = createHistoryCatalog(lifetime.signal)
  const emit = current => source().onmessage({ data: JSON.stringify({ type: 'thread', id: thread.id, thread: current }) })
  const moved = { ...thread, projectId: 'project' }
  await emit(moved)
  archived.resolve(Response.json({ threads: [{ ...thread, archived: true }], workspacePaths: {} }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(catalog.store.getSnapshot().threads[0].archived, true)
  assert.equal(catalog.store.getSnapshot().threads[0].projectId, 'project')
  await emit({ ...moved, archived: false })
  assert.equal(catalog.store.getSnapshot().threads[0].archived, false)
})

test('目录重连仅补当前和活跃分支，移除离线删除的整棵树，其他分支下次打开补读', async t => {
  const source = mockTransport(t)
  const roots = ['current', 'wasRunning', 'newlyRunning', 'cold', 'removed'].map(id => ({ id, cwd: '/project' }))
  const reads = []
  let reconnected = false
  globalThis.fetch = async url => {
    if (url.pathname.endsWith('/catalog')) return Response.json({ projects: [], threads: roots, workspacePaths: {},
      complete: true, ...(reconnected && { activeChildParents: ['newlyRunning'] }) })
    if (url.pathname.endsWith('/archived')) return Response.json({ threads: [], workspacePaths: {} })
    assert.ok(url.pathname.endsWith('/children'))
    const parent = url.searchParams.get('threadId')
    reads.push(parent)
    const active = parent === (reconnected ? 'newlyRunning' : 'wasRunning')
    return Response.json([{ id: parent + '-child', name: reconnected ? 'new' : 'old', status: { type: active ? 'active' : 'idle' } }])
  }
  const catalog = createHistoryCatalog(t.signal)
  await new Promise(setImmediate)
  for (const { id } of roots) await catalog.loadChildren(id)
  await catalog.loadChildren('removed-child')
  catalog.select(roots[0])
  reads.length = 0
  roots.pop()
  reconnected = true
  await source().onmessage({ data: JSON.stringify({ type: 'catalog-ready' }) })
  await new Promise(setImmediate)
  assert.deepEqual(reads.sort(), ['current', 'newlyRunning', 'wasRunning'])
  const state = catalog.store.getSnapshot()
  assert.equal(state.childThreads['removed-child-child'], undefined)
  assert.equal(state.childCatalogs['removed-child'], undefined)
  assert.equal(state.childThreads['newlyRunning-child'].status.type, 'active')
  assert.equal(state.childThreads['wasRunning-child'].status.type, 'idle')
  assert.equal(state.childThreads['cold-child'].name, 'old')
  catalog.select(roots.at(-1))
  await new Promise(setImmediate)
  assert.equal(catalog.store.getSnapshot().childThreads['cold-child'].name, 'new')
  await catalog.loadChildren('cold')
  assert.equal(reads.filter(id => id === 'cold').length, 1)
})

test('父会话删除后在途子清单不能恢复失效分支', async t => {
  mockTransport(t)
  const pending = Promise.withResolvers()
  globalThis.fetch = async url => url.pathname.endsWith('/children') ? pending.promise
    : Response.json({ projects: [], threads: url.pathname.endsWith('/catalog') ? [{ id: 'root' }] : [], workspacePaths: {}, complete: true })
  const catalog = createHistoryCatalog(t.signal)
  await new Promise(setImmediate)
  const read = catalog.loadChildren('root')
  catalog.removeThread('root')
  pending.resolve(Response.json([{ id: 'orphan' }]))
  await read
  assert.deepEqual(catalog.store.getSnapshot().childThreads, {})
  assert.deepEqual(catalog.store.getSnapshot().childCatalogs, {})
})

test('从活动打开的未展开子会话仍跟随原生目录更新与删除', async t => {
  const source = mockTransport(t)
  const root = { id: 'root' }
  const parent = { id: 'parent', parentThreadId: root.id }
  const child = { id: 'child', parentThreadId: parent.id }
  const threads = new Map([parent, child].map(thread => [thread.id, thread]))
  globalThis.fetch = async url => {
    if (url.pathname.endsWith('/catalog')) return Response.json({ projects: [], threads: [root], workspacePaths: {}, complete: true })
    if (url.pathname.endsWith('/archived')) return Response.json({ threads: [], workspacePaths: {} })
    assert.equal(url.pathname, '/api/codex/thread-summary')
    const thread = threads.get(url.searchParams.get('threadId'))
    return thread ? Response.json({ thread }) : Response.json({ error: '会话已删除' }, { status: 400 })
  }
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const catalog = createHistoryCatalog(lifetime.signal)
  await new Promise(resolve => {
    const stop = catalog.store.subscribe(() => {
      if (catalog.store.getSnapshot().busy) return
      stop()
      resolve()
    })
  })
  assert.deepEqual(await catalog.resolveSubagent(child.id, lifetime.signal), {
    childSessionId: child.id, parentSessionId: parent.id, mode: 'continuable',
  })
  assert.equal(catalog.store.getSnapshot().childCatalogs[parent.id], undefined)
  const emit = thread => source().onmessage({ data: JSON.stringify({ type: 'thread', id: child.id, thread }) })
  await emit({ ...child, name: '原生会话已改名' })
  assert.equal(catalog.store.getSnapshot().childThreads[child.id].name, '原生会话已改名')
  threads.delete(child.id)
  await emit(null)
  assert.equal(catalog.store.getSnapshot().childThreads[child.id], undefined)
  await assert.rejects(catalog.resolveSubagent(child.id, lifetime.signal), /会话已删除/)
})

test('实时流重连与补读历史期间持续提示，收到快照后恢复', async t => {
  const currentSource = mockTransport(t)
  let historyRequests = 0
  const first = turn('first', 'completed', [ask])
  globalThis.fetch = async url => {
    assert.equal(url.pathname, '/api/codex/turns')
    historyRequests++
    return Response.json({ data: [first], nextCursor: null })
  }
  const history = createCodexHistory({ effect: activate => t.after(activate()) }, { id: 'thread' })
  const source = currentSource()
  await source.onerror()
  await source.onerror()
  await history.ready
  assert.equal(historyRequests, 1)
  assert.equal(history.session.getSnapshot().openState, 'open')
  assert.equal(history.session.getSnapshot().live.reconnecting, true)
  assert.ok(history.events.getSnapshot().entries.some(entry => entry.event.type === 'user/message'))

  await source.onopen()
  assert.equal(history.session.getSnapshot().live.reconnecting, true)
  await source.onmessage({ data: JSON.stringify({ type: 'snapshot', mode: 'live', page: { data: [first] } }) })
  assert.equal(history.session.getSnapshot().live.reconnecting, false)
})

test('历史投影失败时通知传输，随后仍能恢复会话', async t => {
  const source = mockTransport(t)
  const history = createCodexHistory({ effect: activate => t.after(activate()) }, { id: 'thread' })
  const snapshot = page => source().onmessage({ data: JSON.stringify({ type: 'snapshot', page, mode: 'live' }) })

  assert.equal(await snapshot(null), false)
  assert.equal(history.session.getSnapshot().openState, 'error')
  await snapshot({ data: [turn('first', 'completed', [ask])] })
  assert.equal(history.session.getSnapshot().openState, 'open')
  assert.ok(history.events.getSnapshot().entries.some(({ event }) => event.type === 'user/message'))
})

for (const type of ['snapshot', 'change']) {
  test(`${type} 合并后投影失败，重放相同记录仍能生成事件`, async t => {
    const source = mockTransport(t)
    const history = createCodexHistory({ effect: activate => t.after(activate()) }, { id: 'thread' })
    const emit = frame => source().onmessage({ data: JSON.stringify(frame) })
    const command = { id: 'cmd', type: 'commandExecution', command: 'echo ready', status: 'completed' }
    const round = turn('first', 'inProgress', [ask])
    const snapshot = items => ({ type: 'snapshot', mode: 'live', page: { data: [{ ...round, items }] } })
    if (type === 'change') await emit(snapshot([ask]))
    const frame = type === 'snapshot' ? snapshot([ask, command]) : { type, turn: { id: round.id }, items: [command] }

    const stringify = JSON.stringify
    let failOnce = true
    t.mock.method(JSON, 'stringify', (value, ...options) => {
      if (failOnce && value?.command === command.command) {
        failOnce = false
        throw new Error('工具投影失败')
      }
      return stringify(value, ...options)
    })
    assert.equal(await emit(frame), false)
    assert.equal(history.events.getSnapshot().entries.some(({ event }) => event.data.callId === command.id), false)
    await emit(frame)
    assert.ok(history.events.getSnapshot().entries.some(({ event }) => event.data.callId === command.id))
  })
}

test('搜索定位只向前加载未读过的页，保留较新的聊天窗口', async t => {
  const currentSource = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  await emit({ type: 'snapshot', page: { data: [turn('current', 'completed', [answer])], nextCursor: 'older' }, mode: 'live' })
  const original = history.events.getSnapshot().entries.at(-1)
  let reads = 0
  globalThis.fetch = async url => {
    reads++
    assert.equal(url.searchParams.get('cursor'), 'older')
    return Response.json({ data: [turn('older', 'completed', [ask])], nextCursor: null })
  }
  const hit = { turnId: 'older', itemId: ask.id }
  const target = await history.session.findMessage(hit)
  assert.deepEqual(target, { kind: 'input-message', id: ask.id })
  assert.deepEqual(await history.session.findMessage(hit), target)
  assert.equal(reads, 1)
  assert.strictEqual(history.events.getSnapshot().entries.at(-1), original)
  assert.equal(await history.session.findMessage({ turnId: 'older', itemId: 'missing' }), undefined)
})

test('打开与重连分页会话时只使用尾页', async t => {
  const currentSource = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const requested = []
  globalThis.fetch = async url => {
    requested.push(url.pathname)
    return Response.json([])
  }
  const receive = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const current = turn('current', 'completed', [answer])
  const snapshot = { type: 'snapshot', page: { data: [current], nextCursor: 'older' }, mode: 'live', historyMode: 'paginated' }
  await receive(snapshot)
  await receive({ ...snapshot, page: { ...snapshot.page, data: [turn('new', 'completed', []), current] } })
  assert.equal(history.session.getSnapshot().historyMode, 'paginated')
  assert.equal(history.session.getSnapshot().hasMore, true)
  assert.deepEqual(requested, [])
})

test('原生加载更早暂存一页，聊天消费后才插入旧轮次', async t => {
  const currentSource = mockTransport(t)
  const { session, events } = createCodexHistory({ effect() {} }, { id: 'thread' })
  const receive = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const tail = turn('current', 'completed', [answer])
  await receive({ type: 'snapshot', page: { data: [tail], nextCursor: 'older' }, mode: 'live' })
  const original = events.getSnapshot()
  const cursors = []
  const reply = Promise.withResolvers()
  globalThis.fetch = async url => {
    assert.equal(url.pathname, '/api/codex/turns')
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    return cursor === 'older' ? reply.promise : Response.json({ data: [turn('oldest', 'completed', [])], nextCursor: null })
  }

  const older = session.loadOlder({ deferConsumption: true })
  const duplicate = session.loadOlder({ deferConsumption: true })
  assert.equal(session.getSnapshot().loadingOlder, true)
  reply.resolve(Response.json({ data: [turn('older', 'completed', [ask])], nextCursor: 'oldest' }))
  await Promise.all([older, duplicate])
  assert.equal(session.getSnapshot().historyLoadStatus, 'pendingConsumption')
  assert.strictEqual(events.getSnapshot(), original)
  assert.deepEqual(cursors, ['older'])

  assert.equal(session.consumeOlder(), true)
  assert.equal(session.consumeOlder(), false)
  const expanded = events.getSnapshot()
  assert.equal(expanded.change.kind, 'prepend')
  assert.equal(expanded.entries[0].event.data.codexTurnId, 'older')
  assert.strictEqual(expanded.entries.at(-1), original.entries.at(-1))
  assert.equal(session.getSnapshot().historyLoadStatus, 'idle')

  await session.loadOlder({ deferConsumption: true })
  assert.equal(session.consumeOlder(), true)
  assert.deepEqual(cursors, ['older', 'oldest'])
  assert.equal(session.getSnapshot().hasMore, false)
  assert.equal(session.getSnapshot().historyWasPartial, true)
})

test('切走时取消未完成的旧页，最近会话缓存可从同一游标重新加载', async t => {
  const currentSource = mockTransport(t)
  const retention = createSnapshotStore({ connectionCount: 1 })
  const { session, events } = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' }, undefined, retention)
  await Promise.resolve()
  const snapshot = { type: 'snapshot', page: { data: [turn('current', 'completed', [answer])], nextCursor: 'older' }, mode: 'live' }
  const receive = () => currentSource().onmessage({ data: JSON.stringify(snapshot) })
  await receive()
  const original = events.getSnapshot()
  const started = Promise.withResolvers()
  const stale = Promise.withResolvers()
  globalThis.fetch = (_, { signal }) => {
    started.resolve(signal)
    return stale.promise
  }
  const oldRequest = session.loadOlder({ deferConsumption: true })
  const requestSignal = await started.promise
  retention.set({})
  assert.equal(requestSignal.aborted, true)
  assert.strictEqual(events.getSnapshot(), original)

  retention.set({ connectionCount: 1 })
  await receive()
  globalThis.fetch = async url => {
    assert.equal(url.searchParams.get('cursor'), 'older')
    return Response.json({ data: [turn('fresh', 'completed', [ask])], nextCursor: null })
  }
  await session.loadOlder({ deferConsumption: true })
  stale.resolve(Response.json({ data: [turn('stale', 'completed', [])], nextCursor: null }))
  await oldRequest
  assert.equal(session.consumeOlder(), true)
  assert.equal(events.getSnapshot().entries[0].event.data.codexTurnId, 'fresh')
})

test('回退替换历史窗口时取消旧页，再从新游标读取', async t => {
  const currentSource = mockTransport(t)
  const { session, events } = createCodexHistory({ effect() {} }, { id: 'thread' })
  const source = currentSource()
  const snapshot = (id, nextCursor, replace = false) => source.onmessage({ data: JSON.stringify({
    type: 'snapshot', page: { data: [turn(id, 'completed', [answer])], nextCursor }, mode: 'live', replace,
  }) })
  await snapshot('before-revert', 'old-cursor')

  const started = Promise.withResolvers()
  const stale = Promise.withResolvers()
  const cursors = []
  globalThis.fetch = async (url, { signal }) => {
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    if (cursor === 'old-cursor') {
      started.resolve(signal)
      return stale.promise
    }
    return Response.json({ data: [turn('earlier', 'completed', [ask])], nextCursor: null })
  }

  const oldRequest = session.loadOlder({ deferConsumption: true })
  const oldSignal = await started.promise
  await snapshot('after-revert', 'new-cursor', true)
  assert.equal(oldSignal.aborted, true)
  assert.equal(source.closed, undefined)
  assert.equal(session.getSnapshot().historyLoadStatus, 'idle')
  await session.loadOlder({ deferConsumption: true })
  stale.resolve(Response.json({ data: [turn('stale', 'completed', [])], nextCursor: null }))
  await oldRequest

  assert.deepEqual(cursors, ['old-cursor', 'new-cursor'])
  assert.equal(session.consumeOlder(), true)
  assert.deepEqual(events.getSnapshot().entries.filter(({ event }) => event.type === 'turn/start')
    .map(({ event }) => event.data.codexTurnId), ['earlier', 'after-revert'])
})

test('旧页读取失败时保持会话打开，并可重试原游标', async t => {
  const currentSource = mockTransport(t)
  const { session, events } = createCodexHistory({ effect() {} }, { id: 'thread' })
  await currentSource().onmessage({ data: JSON.stringify({
    type: 'snapshot', page: { data: [turn('current', 'completed', [answer])], nextCursor: 'older' }, mode: 'live',
  }) })
  const original = events.getSnapshot()
  const cursors = []
  globalThis.fetch = async url => {
    cursors.push(url.searchParams.get('cursor'))
    return cursors.length === 1 ? Response.json({ error: '原生历史读取失败' }, { status: 503 })
      : Response.json({ data: [turn('older', 'completed', [ask])], nextCursor: null })
  }
  await session.loadOlder({ deferConsumption: true })
  assert.equal(session.getSnapshot().openState, 'open')
  assert.equal(session.getSnapshot().historyLoadStatus, 'error')
  assert.strictEqual(events.getSnapshot(), original)
  await session.loadOlder({ deferConsumption: true })
  assert.equal(session.consumeOlder(), true)
  assert.deepEqual(cursors, ['older', 'older'])
})

test('离线新增整屏轮次后，补页摘要中的最终回复仍按条目游标顺序出现', async t => {
  const current = mockTransport(t)
  const history = createCodexHistory({ effect: install => t.after(install()) }, { id: 'thread' })
  const emit = frame => current().onmessage({ data: JSON.stringify(frame) })
  const preferences = { prefetch: false, openTurns: 3, manualTurns: 15 }
  const snapshot = (page, replaying) => emit({ type: 'snapshot', mode: 'live', historyMode: 'paginated', page, preferences, replaying })
  const first = { ...answer, id: 'first' }
  const middle = { ...answer, id: 'middle' }
  const final = { ...answer, id: 'final', phase: 'final_answer' }
  const replies = () => history.events.getSnapshot().entries.filter(row => row.event.type === 'assistant/message')
    .map(row => row.event.data.message.id)
  await snapshot({ data: [{ ...turn('old', 'inProgress', [ask, first]), itemsView: 'full' }] })
  await current().checkpoint('seen')
  globalThis.fetch = async url => {
    assert.equal(url.searchParams.get('cursor'), 'gap')
    const page = { data: [{ ...turn('old', 'completed', [ask, final]), itemsView: 'summary' }], nextCursor: null }
    return new Response('data: ' + JSON.stringify({ page, done: true }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  await snapshot({ data: ['a', 'b', 'c'].map(id => turn(id, 'completed', [])), nextCursor: 'gap' }, true)
  assert.deepEqual(replies(), ['first'])
  await emit({ type: 'change', turn: { id: 'old' }, items: [middle, final], onlyIfLoaded: true })
  await current().checkpoint('end')
  assert.deepEqual(replies(), ['first', 'middle', 'final'])
})

test('a reconnect across a page gap fills that gap without discarding the existing window', async t => {
  const currentSource = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const first = turn('first', 'completed', [ask])
  await emit({ type: 'snapshot', page: { data: [first], nextCursor: null }, mode: 'live' })
  const firstEvent = history.events.getSnapshot().entries[0]
  let pages = 0
  globalThis.fetch = async url => {
    assert.equal(url.searchParams.get('cursor'), 'gap')
    pages++
    return Response.json({ data: [turn('second', 'completed', []), first], nextCursor: 'unused' })
  }
  await emit({ type: 'snapshot', page: { data: [turn('third', 'completed', [])], nextCursor: 'gap' }, mode: 'live' })
  const final = history.events.getSnapshot()
  assert.equal(pages, 1)
  assert.equal(final.change.kind, 'append')
  assert.deepEqual(final.entries.filter(entry => entry.event.type === 'turn/start').map(entry => entry.event.data.codexTurnId), ['first', 'second', 'third'])
  assert.strictEqual(final.entries[0], firstEvent)
  assert.equal(final.hasMore, false)
})

test('失败轮次的已读锚点是 DSH 原生错误消息而不是此前的提示词', async t => {
  const currentSource = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const failed = { ...turn('failed', 'failed', [ask]), error: { message: 'native result failure' } }
  const readState = { revision: 'failed-result', firstUnread: { type: 'turn', turnId: 'failed' } }
  await emit({ type: 'snapshot', page: { data: [failed], nextCursor: null }, mode: 'live', readState })
  const end = history.events.getSnapshot().entries.at(-1).event
  assert.deepEqual(history.session.getSnapshot().reading, {
    readState, target: { kind: 'turn-error', id: String(end.data.turn) },
  })
})

test('重连快照移除回退轮次和对应图片，保留已有轮次的附件', async t => {
  const currentSource = mockTransport(t)
  const originalImage = globalThis.Image
  t.after(() => { globalThis.Image = originalImage })
  globalThis.Image = class {
    naturalWidth = 1
    naturalHeight = 1
    decode() {}
  }
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const emit = frame => currentSource().onmessage({ data: JSON.stringify(frame) })
  const image = id => ({ id, type: 'userMessage', content: [{ type: 'image', url: 'data:image/png;base64,AA==' }] })
  const older = turn('earlier', 'completed', [image('keep-image')])
  const removed = turn('removed', 'completed', [image('old-image'), answer])
  const snapshot = data => emit({ type: 'snapshot', page: { data, nextCursor: null }, mode: 'live' })
  await snapshot([removed, older])
  const references = Object.fromEntries(history.events.getSnapshot().entries.filter(({ event }) => event.type === 'user/message')
    .map(({ event }) => [event.data.id, event.data.content[0].attachment]))
  const read = id => history.session.readAttachment(references[id])
  assert.deepEqual((await read('old-image')).value.data, new Uint8Array([0]))
  const previous = history.events.getSnapshot().entries[0]
  await snapshot([older])
  const current = history.events.getSnapshot()
  assert.equal(current.change.kind, 'replace')
  assert.strictEqual(current.entries[0], previous)
  assert.equal(current.entries.some(entry => entry.event.data.codexTurnId === 'removed'), false)
  assert.equal((await read('old-image')).ok, false)
  assert.deepEqual((await read('keep-image')).value.data, new Uint8Array([0]))
  await snapshot([])
  assert.deepEqual(history.events.getSnapshot().entries, [])
  assert.equal(history.session.getSnapshot().live.lastTurnStatus, undefined)
  assert.equal((await read('keep-image')).ok, false)
})

test('以问答开头的轮次保留答复定位，后续插话不会成为轮首编辑目标', async t => {
  const currentSource = mockTransport(t)
  const history = createCodexHistory({ effect() {} }, { id: 'thread' })
  const reply = { id: 'qa', type: 'userMessage', content: [{ type: 'text', text:
    '<send_user_message_question_reply>{"questionItemId":"one","question":"Which environment?","answer":"Staging"}</send_user_message_question_reply>' }] }
  const steer = { ...ask, id: 'steer' }
  const page = { data: [turn('reply-turn', 'completed', [reply, steer, answer])], nextCursor: null }
  await currentSource().onmessage({ data: JSON.stringify({ type: 'snapshot', page, mode: 'live' }) })
  const entries = history.events.getSnapshot().entries.map(({ event }) => event)
  const start = entries.find(event => event.type === 'turn/start')
  const inserted = entries.find(event => event.type === 'user/message' && event.data.id === steer.id)
  assert.equal(history.session.editableInput(start.data.turn, inserted.seq), undefined)
  assert.equal(history.session.finishedTurnOfReply(answer.id), 'reply-turn')
  assert.deepEqual(await history.session.findMessage({ turnId: 'reply-turn', itemId: reply.id }), { kind: 'tool-call', id: 'qa' })
})

test('目录加载完成时保留用户先打开的全局面板', t => {
  const opened = []
  const services = new Map()
  const store = createSnapshotStore({ busy: true, threads: [{ id: 'existing', cwd: '/workspace' }],
    projects: [], workspacePaths: {}, newThreadIds: [], childThreads: {} })
  const ctx = {
    provide: (id, value) => services.set(id, value),
    slots: { subscribe() {} },
    effect(install) { const stop = install(); if (stop) t.after(stop) },
    inject(_services, install) { install(this) },
    uiWorkspace: { openSession: id => opened.push(id) },
    layout: { panelInfo: createSnapshotStore({ activePanelId: 'settings' }) },
  }
  provideCodexControllers(ctx, { store })
  store.update(state => { state.busy = false })
  assert.deepEqual(opened, [])
  assert.equal(services.get('sessions').list.getSnapshot().phase, 'ready')
})
