import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { createHarnessControllers } from '../src/client/native-dsh/harness-controllers.js'

const storeModule = `data:text/javascript,${encodeURIComponent(`
  export function createSnapshotStore(initial) {
    let value = initial
    const listeners = new Set()
    function set(next) { value = next; for (const listener of listeners) listener() }
    return { getSnapshot: () => value, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }, set,
      update(edit) { const next = structuredClone(value); edit(next); set(next) } }
  }
`)}`
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-client-store') return { shortCircuit: true, url: storeModule }
    const source = {
      react: `export const Fragment = Symbol(), createElement = (type, props, ...children) => ({ type, props, children });
        export const useCallback = value => value, useSyncExternalStore = (_subscribe, snapshot) => snapshot(),
          useLayoutEffect = () => {}, useRef = current => ({ current }), cloneElement = null, isValidElement = null
        let state
        export function useState(initial) {
          state ??= initial
          return [state, next => { state = typeof next === 'function' ? next(state) : next }]
        }`,
      'react/jsx-runtime': 'export const Fragment = Symbol(), jsx = (type, props) => ({ type, props }), jsxs = jsx',
      'react-dom': 'export const createPortal = null',
      '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.module.css': 'export default { hoverTime: "hover-time" }',
      '@deepseek-ai/dsh-client-ui-approval/src/client/ApprovalPanel.module.css': 'export default {}',
      '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css': 'export default {}',
      '@deepseek-ai/dsh-client-ui-primitives/src/client/ZoomControls.module.css': 'export default {}',
      '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ContextBody.module.css': 'export default {}',
      '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css': 'export default {}',
      '@deepseek-ai/dsh-client-ui-primitives': `export const Toast = null, Button = null, IconChevronDownOutlineRegular = null,
        Tooltip = null,
        Menu = null, Modal = null, StateDot = null, IconPinFillRegular = null, IconTrashOutlineRegular = null, MenuItemButton = null`,
      './source-brand.jsx': 'export const SourceMark = null, sourceArtwork = () => undefined',
      './stats-view.jsx': 'export const statsLabels = {}; export function CodexStats() {}',
      './model-default-settings.jsx': 'export function installModelDefaultSettings() {}',
      './codex-settings.jsx': "export const codexSettingsItem = 'settings.codex.item'",
      '@deepseek-ai/dsh-client-ui-trajectory/src/client/TrajectoryView.tsx': 'export function TrajectoryView() {}',
    }[specifier]
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` }
    return next(specifier, context)
  },
  load(url, context, next) {
    const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
    if (!loader) return next(url, context)
    const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
    return { format: 'module', shortCircuit: true, source: code }
  },
})
const { installModelPicker } = await import('../src/client/native-dsh/model-picker.js')
const { installAcpModelPicker } = await import('../src/client/native-acp/model-picker.js')
const { installPermissions } = await import('../src/client/native-dsh/permissions.js')
const { installAcpPermissionPicker } = await import('../src/client/native-acp/permissions.jsx')
const { installTurnViews } = await import('../src/client/native-dsh/turn-views.jsx')
const { installHarnessPicker, syncSessionSourceMarks, withWorkspaceSourceMenu } = await import('../src/client/native-dsh/harness-picker.jsx')
const { provideSessionSource } = await import('../src/client/native-dsh/session-source.jsx')
const { installFileDownloads } = await import('../src/client/native-dsh/file-downloads.jsx')
const { installCodexApprovals } = await import('../src/client/native-dsh/approval-ui.jsx')
const { installArchiveView } = await import('../src/client/native-dsh/archive-view.jsx')
const { SlotCore } = await import('@deepseek-ai/dsh-client-ui-slots/src/client/index.ts')
const { MenuRegistry } = await import('@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts')
const { registerSessionMenus } = await import('@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/context-menus.tsx')
hook.deregister()
const { createSnapshotStore } = await import(storeModule)

const rawId = 'same'
const displayId = 'codex:same'

function sessionSources(ids) {
  const source = id => ({
    id, sessions: { list: createSnapshotStore({ ids: [], byId: {}, projectionsBySession: {} }) },
    workspaces: { list: createSnapshotStore({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }) },
  })
  return createHarnessControllers(ids.map(source), undefined, ids[0], {
    namespaceBase: ids.length === 1, workspaceOrder: createSnapshotStore([]),
  })
}

test('审批与附件跟随 DSH Factory 的注册和卸载，保留其他插件的后续包装', async () => {
  const ctx = new Context()
  const core = new SlotCore()
  const approval = 'conversation.approval.card'
  const user = 'conversation.chat.user.content'
  const Native = () => null
  let labels
  ctx.provide('locale', { register: () => () => {}, bind: () => key => key })
  ctx.provide('slots', {
    hostFace: () => ({ factoryOf: name => core.factory(name), subscribeFactory: (name, cb) => core.subscribeFactory(name, cb) }),
    inject: (_, install) => install(),
    register(options) { if (options.id === 'codex-approval') labels = options.inject().nativeLabels },
  })
  core.registerFactory({ name: user, scope: 'root' }, Native)
  installFileDownloads(ctx)
  installCodexApprovals(ctx)
  assert.equal(labels.getSnapshot(), false)
  const unregister = core.registerFactory({ name: approval, scope: 'root' }, Native)
  await Promise.resolve()
  const card = core.factory(approval)
  assert.equal(labels.getSnapshot(), true)
  const rendered = card.component({ codexChoiceLabels: { allow: '本轮' }, t: key => key })
  assert.equal(rendered.type, Native)
  assert.equal(rendered.props.t('allow'), '本轮')
  assert.equal(rendered.props.t('other'), 'other')
  unregister()
  await Promise.resolve()
  assert.equal(card.component, Native)
  assert.equal(labels.getSnapshot(), false)
  const unregisterReadOnly = core.registerFactory({ name: approval, scope: 'root' }, Native)
  Object.freeze(core.factory(approval))
  await Promise.resolve()
  assert.equal(labels.getSnapshot(), false)
  unregisterReadOnly()
  core.registerFactory({ name: approval, scope: 'root' }, Native)
  await Promise.resolve()
  assert.equal(labels.getSnapshot(), true)
  const file = { name: 'report', downloadUrl: 'download' }
  const content = core.factory(user)
  const { children } = content.component({ content: { attachments: [{ type: 'file', file }] } }).props
  assert.equal(children[0].type, Native)
  assert.deepEqual(children[1].props.files, [file])
  const other = () => 'other'
  content.component = other
  await ctx.fiber.dispose()
  assert.equal(content.component, other)
  assert.equal(core.factory(approval).component, Native)
  assert.equal(labels.getSnapshot(), false)
})

test('归档改名只接管当前来源的已归档会话，原生弹窗卸载时复原', async () => {
  const ctx = new Context()
  const native = () => null
  const dialog = { options: { id: 'workspace.session-rename' }, component: native }
  const calls = []
  const overlays = []
  ctx.provide('slots', { entries: name => name === 'shell.overlay' ? overlays : [], inject() {} })
  ctx.provide('locale', { register: () => () => {}, bind: () => key => key })
  ctx.provide('workspaces', { list: createSnapshotStore({ archivedSessionIds: ['ours', 'foreign'] }) })
  ctx.provide('sessions', { using(id, options, run) {
    const session = { rename(title, unarchive) { calls.push([id, title, unarchive]); return { ok: true } } }
    return run({ binding: { session } })
  } })
  installArchiveView(ctx, assert.fail, id => id === 'foreign' ? undefined : id)
  await new Promise(setImmediate)
  overlays.push(dialog)
  ctx.emit('slots/changed', 'shell.overlay')
  const renameSession = () => {}
  const show = sessionId => dialog.component({ useRenameRequest: select => select({ sessionId }), renameSession }).props
  assert.equal(show('foreign').renameSession, renameSession)
  assert.equal(show('active').renameSession, renameSession)
  await show('ours').renameSession('ours', '新标题')
  assert.deepEqual(calls, [['ours', '新标题', true]])
  overlays.pop()
  ctx.emit('slots/changed', 'shell.overlay')
  assert.equal(dialog.component, native)
  await ctx.fiber.dispose()
})

test('聚合页只为 DSH 回复装配原生评价，未启用 ACP 时也跳过 Codex', t => {
  for (const ids of [['dsh', 'codex'], ['dsh', 'codex', 'grok']]) {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const injected = []
    function NativeFeedback({ openDialog }) { return openDialog() }
    const feedback = { options: { id: 'feedback' }, component: NativeFeedback,
      inject(id) { injected.push(id); return { openDialog: () => id } } }
    ctx.provide('contextMenus', { register() {} })
    const actions = 'conversation.chat.assistant-actions'
    const entries = []
    ctx.provide('slots', { entries: name => name === actions ? entries : [] })
    provideSessionSource(ctx, sessionSources(ids))
    // 原生插件依赖 sessions，在来源控制器提供之后才注册评价。
    entries.push(feedback)
    ctx.emit('slots/changed', actions)
    const render = id => feedback.component({ ...feedback.inject(id), messageId: 'reply' })
    assert.equal(render(displayId), null)
    if (ids.includes('grok')) assert.equal(render('grok:same'), null)
    const native = render(rawId)
    assert.equal(native.type(native.props), rawId)
    assert.deepEqual(injected, [rawId])
  }
})

test('原生侧栏和标题栏只复制来源的原生 ID，其他菜单操作保留展示 ID', async () => {
  const agent = '4284255f-1078-4472-986a-59416c96d701'
  for (const ids of [['dsh', 'codex', agent], [agent]]) {
    const ctx = new Context()
    const menus = new MenuRegistry(() => assert.fail('菜单解析失败'))
    const allowed = createSnapshotStore(true)
    const copied = []
    const pinned = []
    ctx.provide('contextMenus', menus)
    ctx.provide('slots', { entries: () => [] })
    ctx.provide('locale', { ...createSnapshotStore('zh'), bind: () => key => key })
    ctx.provide('remoteAccess', { source: () => allowed })
    ctx.provide('uiSession', { sessionStatus: { ...createSnapshotStore(new Map()), readingReady: allowed } })
    try {
      provideSessionSource(ctx, sessionSources(ids))
      registerSessionMenus(ctx, { copySessionId: id => copied.push(id), pinSession: id => pinned.push(id) })
      const select = (kind, sessionId, action) => {
        const value = Object.freeze({ sessionId, displayTitle: '会话' })
        menus.resolve({ kind, value }).select(action)
      }
      // 未打开的会话也可复制，原生 ID 可能自带冒号，甚至看起来像另一个来源。
      const acp = agent + ':codex:part:2'
      select('session', acp, 'session.id/copy')
      select('sessionHeader', acp, 'session.id/copy')
      select('session', acp, 'session.pin/pin')
      assert.deepEqual(copied.splice(0), ['codex:part:2', 'codex:part:2'])
      assert.deepEqual(pinned, [acp])
      if (ids.includes('codex')) {
        select('session', displayId, 'session.id/copy')
        select('sessionHeader', 'codex:child', 'session.id/copy')
        select('session', 'native:original', 'session.id/copy')
        assert.deepEqual(copied, [rawId, 'child', 'native:original'])
      }
    } finally {
      await ctx.fiber.dispose()
      menus.dispose()
    }
    assert.equal(menus.register, MenuRegistry.prototype.register)
  }
})

const SessionBrowser = withWorkspaceSourceMenu('workspace', { getSnapshot: () => null })
const nativeBrowser = SessionBrowser({ useContextMenu: () => ({ getTriggerProps: () => ({}) }) }).props.children[0]
const sessionMenu = nativeBrowser.props.useContextMenu()

function sessionRow(group, id, source, rowKey = 'session:' + id) {
  const target = id && { kind: 'session', value: { sessionId: id } }
  const trigger = sessionMenu.getTriggerProps(group === 'recent' ? { kind: 'recentSession', value: { target } } : target)
  const attrs = new Map()
  const mark = source && {
    dataset: { harnessSource: source },
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: name => attrs.delete(name),
    hasAttribute: name => attrs.has(name),
  }
  return {
    dataset: { rowKey, harnessSession: trigger['data-harness-session'] },
    firstElementChild: { childElementCount: mark ? 1 : 0 },
    // 原生 HoverCard 为每个会话生成独立的包裹元素。
    parentElement: { parentElement: group },
    querySelector: () => mark,
    visible: () => mark && attrs.get('display') !== 'none',
  }
}

test('悬停卡片的来源名称沿用原生时间行样式，未知来源不占行', () => {
  let hover
  const ctx = {
    effect() {}, inject() {}, locale: { bind() {} },
    slots: {
      inject(name, register) { if (name === 'sidebar.session.row.hover') register() },
      register(options, component) { hover = sessionId => component({ ...options.inject(), sessionId }) },
    },
  }
  installHarnessPicker(ctx, [{ id: 'codex', name: 'Codex' }, { id: 'grok', name: 'Grok' }], {
    sessions: { list: createSnapshotStore({ byId: {} }) },
    sessionIdentity: id => ({ sourceId: id.split(':')[0] }),
  })
  for (const [id, name] of [[displayId, 'Codex'], ['grok:old', 'Grok']]) {
    const { props } = hover(id)
    assert.equal(props.children, name)
    assert.equal(props.className, 'hover-time')
  }
  assert.equal(hover('unknown:id'), undefined)
})

test('角标按工作区内当前可见的连续来源去重，筛选和拖动后恢复新的段首', () => {
  const a = sessionRow('one', 'codex:a', 'codex')
  const b = sessionRow('one', 'codex:b', 'codex')
  const c = sessionRow('one', 'c', 'dsh')
  const d = sessionRow('one', 'codex:d', 'codex')
  const e = sessionRow('two', 'codex:e', 'codex')
  function visible(...rows) {
    syncSessionSourceMarks(rows)
    return rows.filter(row => row.visible()).map(row => row.dataset.rowKey)
  }
  assert.deepEqual(visible(a, b, c, d, e), ['session:codex:a', 'session:c', 'session:codex:d', 'session:codex:e'])
  assert.deepEqual(visible(a, b, d, e), ['session:codex:a', 'session:codex:e'])
  assert.deepEqual(visible(b, a, c, d, e), ['session:codex:b', 'session:c', 'session:codex:d', 'session:codex:e'])
})

test('归档行在原生空位显示来源，和普通行按同一顺序去重', () => {
  const native = sessionRow('one', 'native', 'dsh')
  const archived = sessionRow('one', 'codex:old')
  const active = sessionRow('one', 'codex:new', 'codex')
  const agent = sessionRow('one', 'grok:old')
  const ids = new Set(['codex:old', 'grok:old'])
  const source = id => ({ id: id.split(':')[0] })
  const sync = row => syncSessionSourceMarks([native, row, active, agent], source, ids)
  const slots = sync(archived)
  assert.equal(native.visible(), true)
  assert.equal(active.visible(), false)
  assert.deepEqual(slots, [
    { sessionId: 'codex:old', cell: archived.firstElementChild, key: archived.dataset.rowKey },
    { sessionId: 'grok:old', cell: agent.firstElementChild, key: agent.dataset.rowKey },
  ])

  // Portal 挂载后会再同步一次，不能把自己的角标当作原生状态而移除。
  const mounted = sessionRow('one', 'codex:old', 'codex')
  assert.equal(sync(mounted)[0].cell, mounted.firstElementChild)
  assert.equal(mounted.visible(), true)
  assert.equal(active.visible(), false)

  // 取消归档后状态点占用行首，角标应顺延到下一个可用位置。
  ids.delete('codex:old')
  archived.firstElementChild.childElementCount = 1
  assert.deepEqual(sync(archived), [slots[1]])
  assert.equal(active.visible(), true)
})

test('按分组时位置键不参与会话来源判断，工作区副本各自显示归档段首', () => {
  const id = 'codex:old'
  const original = sessionRow('main', id, undefined, 'session:project:codex:old')
  const copy = sessionRow('copy', id, undefined, 'session:copy:codex:old')
  const live = sessionRow('main', 'codex:live', 'codex', 'session:project:codex:live')
  const source = key => ({ id: key === id ? 'codex' : 'dsh' })
  const slots = syncSessionSourceMarks([sessionRow('main', 'native', 'dsh'), original, live, copy], source, new Set([id]))
  assert.equal(live.visible(), false)
  assert.deepEqual(slots.map(slot => slot.sessionId), [id, id])
  assert.equal(slots[0].cell, original.firstElementChild)
  assert.equal(slots[1].cell, copy.firstElementChild)
  assert.notEqual(slots[0].key, slots[1].key)
})

test('最近会话沿用原生目标区分状态行，只有空草稿使用当前草稿 ID', () => {
  const draft = sessionRow('recent', undefined, undefined, 'session:recent:codex:draft')
  const running = sessionRow('recent', 'agent:busy', undefined, 'session:recent:agent:busy')
  const next = sessionRow('recent', 'codex:other', 'codex', 'session:recent:codex:other')
  const sources = new Map([['codex:draft', { id: 'codex' }], ['agent:busy', { id: 'agent' }]])
  const slots = syncSessionSourceMarks([draft, running, next], id => sources.get(id), new Set(), 'codex:draft')
  assert.deepEqual(slots.map(slot => slot.sessionId), ['codex:draft'])
  assert.equal(next.visible(), true)
})

test('首行状态占位时顺延角标，中间不同来源的状态行仍分段，草稿切换后重新判定', () => {
  const draft = sessionRow('flat', 'draft', 'codex')
  const busy = sessionRow('flat', 'codex:running')
  const first = sessionRow('flat', 'codex:first', 'codex')
  const clock = sessionRow('flat', 'agent:clock')
  const last = sessionRow('flat', 'codex:last', 'codex')
  const sources = new Map([['codex:running', { id: 'codex' }], ['agent:clock', { id: 'agent' }]])
  const sync = () => syncSessionSourceMarks([draft, busy, first, clock, last], id => sources.get(id))
  sync()
  assert.deepEqual([draft.visible(), first.visible(), last.visible()], [true, false, true])
  draft.querySelector().dataset.harnessSource = 'agent'
  sync()
  assert.deepEqual([draft.visible(), first.visible(), last.visible()], [true, true, true])
})

test('工作区新建菜单保持触发行的操作区可见，关闭后仍跟随原生菜单', () => {
  const Browser = withWorkspaceSourceMenu('workspace', { getSnapshot: () => null })
  const row = { kind: 'workspace', value: { workspaceId: 'one', displayTitle: 'One' } }
  let bottom = 406
  const button = {
    closest: () => row, getAttribute: () => '新建 One',
    ownerDocument: { documentElement: { clientHeight: 940 } },
    getBoundingClientRect: () => ({ left: 241, top: bottom - 24, bottom }),
  }
  let nativeOpener = null
  const render = hooks => Browser({
    ...hooks, t: (_, { name }) => '新建 ' + name,
    useContextMenu: () => ({ getTriggerProps: (_, handlers, opener) => ({
      ...handlers, onContextMenu: () => { nativeOpener = opener },
    }) }),
  }).props.children
  const view = () => render({ useContextMenuOpener: select => select(nativeOpener) })
  const current = () => view()[0].props
  const menu = () => view().find(child => child.props?.open)?.props
  const click = { target: { closest: () => button }, currentTarget: row, stopPropagation() {} }
  const trigger = current().useContextMenu().getTriggerProps(row, undefined, 'first')
  trigger.onClickCapture(click)
  assert.equal(current().useContextMenuOpener(id => id === 'first'), true)
  assert.equal(current().useContextMenuOpener(id => id === 'second'), false)
  assert.deepEqual(menu().anchorPoint, { x: 241, y: 406 })
  assert.equal(menu().side, 'bottom')
  trigger.onClickCapture(click)
  assert.equal(current().useContextMenuOpener(id => id === 'first'), false)
  // 侧栏滚动后再次点击同一行，要重新读取按钮在视口内的位置。
  bottom = 904
  trigger.onClickCapture(click)
  assert.deepEqual(menu().anchorPoint, { x: 241, y: 880 })
  assert.equal(menu().side, 'top')
  menu().onClose()
  trigger.onContextMenu()
  assert.equal(current().useContextMenuOpener(id => id === 'first'), true)

  // 旧版 DSH 按菜单目标判断行是否展开，不提供 opener。
  const legacy = () => render({ useContextMenuTarget: select => select(null) })[0].props
  const oldTrigger = legacy().useContextMenu().getTriggerProps(row)
  oldTrigger.onClickCapture(click)
  assert.equal(legacy().useContextMenuTarget(target => target?.value.workspaceId === 'one'), true)
  oldTrigger.onClickCapture(click)
  assert.equal(legacy().useContextMenuTarget(target => target !== null), false)
})

function controls(t, { remote, session, entries, fetch }) {
  const disposers = []
  const owner = new AbortController()
  const binding = { session, ctx: { effect: activate => disposers.push(activate()) } }
  const registrations = new Map()
  const commands = new Map()
  const originalDocument = globalThis.document
  globalThis.document = { baseURI: 'http://dsh.test/' }
  t.mock.method(globalThis, 'fetch', fetch)
  t.after(() => {
    owner.abort()
    for (const dispose of disposers.reverse()) dispose?.()
    globalThis.document = originalDocument
  })
  const ctx = {
    remote,
    connection: { generation: createSnapshotStore(0) },
    get: key => key === 'remote.permissionPresets' ? remote.permissionPresets : undefined,
    sessions: {
      list: createSnapshotStore({ byId: { [rawId]: { cwd: '/dsh' }, [displayId]: { cwd: '/codex' } } }),
      binding: id => id === displayId ? binding : undefined,
      subagentAddress: () => undefined,
    },
    locale: { bind: () => key => key, register: () => () => {} },
    slots: {
      entries: name => entries[name] ? [entries[name]] : [],
      inject: (_name, activate) => activate(),
      register(options, component) {
        registrations.set(options.id, { ...options, component })
        return () => registrations.delete(options.id)
      },
    },
    commandUi: { register: command => { commands.set(command.name, command); return () => commands.delete(command.name) } },
    on: () => () => {},
    effect: activate => disposers.push(activate()),
    inject(_services, callback) { callback(this) },
  }
  return { ctx, commands, binding, registrations, signal: owner.signal }
}

test('混排模型菜单各用自己的目录，且 Codex 选择写入原始线程', async t => {
  const state = { live: { mode: 'live', status: { type: 'idle' } } }
  const modelDraft = { ...createSnapshotStore(undefined), clear() {} }
  const before = { provider: 'openai', model: 'codex-old', reasoningEffort: 'high' }
  const after = { provider: 'openai', model: 'codex-new', reasoningEffort: 'high' }
  const fallback = { provider: 'openai', model: 'codex-low-only', reasoningEffort: 'low' }
  const projection = createSnapshotStore({ next: before })
  const session = {
    modelDraft, projections: { faceOf: () => projection }, getSnapshot: () => state, subscribe: () => () => {},
    publishModel: selection => projection.set({ next: selection }),
  }
  const dshCatalog = { default: { provider: 'dsh', model: 'native-model' }, groups: [{ id: 'dsh', models: [{ id: 'native-model' }] }], failures: [] }
  const priority = { id: 'priority', name: 'Fast' }
  const ultra = { id: 'ultrafast', name: 'Ultrafast' }
  const modelOption = ({ model }, efforts, serviceTiers) => ({ id: model, serviceTiers,
    reasoning: { defaultEffort: 'low', efforts: efforts.map(id => ({ id })) } })
  const codexCatalog = { default: before, groups: [{ id: 'openai', models: [
    modelOption(before, ['low', 'medium', 'high'], [priority, ultra]),
    modelOption(after, ['low', 'medium', 'high'], [priority]), modelOption(fallback, ['low'], []),
  ] }], failures: [] }
  const nativeRequests = []
  const modelCatalog = async () => ({ ok: true, value: dshCatalog })
  const selectModel = async selection => { nativeRequests.push(selection); return { ok: true } }
  const remote = { models: { catalog: modelCatalog }, session: { selectModel } }
  const native = { available: true, directory: createSnapshotStore({ groups: dshCatalog.groups }),
    select: selection => selectModel({ ...selection, sessionId: rawId }) }
  function NativePicker() {}
  const slot = { inject: () => native, component: NativePicker }
  const codexRequests = []
  const { ctx, commands, signal } = controls(t, { session, remote, entries: { 'conversation.input.model': slot }, async fetch(url, request) {
    if (url.pathname === '/api/codex/models') return Response.json(codexCatalog)
    const params = JSON.parse(request.body)
    codexRequests.push([url.pathname, params])
    return Response.json({ selection: { ...after, model: params.model ?? after.model, serviceTier: params.serviceTier } })
  } })
  installModelPicker(ctx, signal, true)
  const removeCommand = ctx.commandUi.register({ name: 'model', available: () => true })
  t.after(removeCommand)

  assert.strictEqual(remote.models.catalog, modelCatalog)
  assert.strictEqual(remote.session.selectModel, selectModel)
  assert.deepEqual((await remote.models.catalog()).value, dshCatalog)
  assert.equal(commands.get('model').available({ sessionId: rawId }), true)
  assert.equal(commands.get('model').available({ sessionId: displayId }), false)
  assert.strictEqual(slot.inject(rawId), native)
  assert.strictEqual(slot.component(native).type, NativePicker)
  await slot.inject(rawId).select(dshCatalog.default)

  const picker = slot.inject(displayId)
  await picker.load()
  const modelControls = available => {
    const view = slot.component({ ...picker, available, sessionId: displayId, useSession: select => select(state) })
    return view.type(view.props)
  }
  assert.equal(modelControls(false), null, '模型选择不可用时不保留空的按钮组占位')
  const speedControl = () => {
    const [speed, native] = modelControls(true).children
    assert.strictEqual(native.type, NativePicker)
    return speed && speed.type(speed.props).props.children[0]
  }
  assert.deepEqual(picker.directory.getSnapshot().groups, codexCatalog.groups)
  await picker.select({ provider: after.provider, model: after.model })
  assert.deepEqual(nativeRequests, [{ ...dshCatalog.default, sessionId: rawId }])
  assert.deepEqual(codexRequests, [['/api/codex/thread-action', { action: 'model', threadId: rawId, ...after }]])
  assert.deepEqual(projection.getSnapshot().next, after)

  const fastButton = () => speedControl().props.children.props
  assert.equal(fastButton().role, 'switch')
  assert.equal(fastButton()['aria-checked'], false)
  await fastButton().onClick()
  assert.deepEqual(codexRequests.at(-1)[1], { action: 'model', threadId: rawId, serviceTier: 'priority' })
  const fast = picker.directory.getSnapshot()
  assert.deepEqual(fast.current, { ...after, serviceTier: 'priority' })
  assert.equal(fastButton()['aria-checked'], true)
  assert.deepEqual(fast.groups, codexCatalog.groups)
  assert.equal(slot.inject(rawId).selectSpeed, undefined)
  await picker.select(fallback)
  assert.deepEqual(codexRequests.at(-1)[1], { action: 'model', threadId: rawId, ...fallback, serviceTier: 'default' })
  assert.equal(speedControl(), null)
  projection.set({ next: after })

  // 原生线程仍是未提供加速的模型，Profile 已预览新的模型。不要对旧模型写入速度。
  session.nativeModelSelection = () => fallback
  await picker.selectSpeed('priority')
  assert.deepEqual(modelDraft.getSnapshot(), { serviceTier: 'priority' })
  assert.equal(codexRequests.length, 3)
  modelDraft.set(undefined)
  session.nativeModelSelection = () => after
  state.live.status.type = 'notLoaded'
  await fastButton().onClick()
  assert.deepEqual(modelDraft.getSnapshot(), { serviceTier: 'priority' })
  assert.deepEqual(picker.directory.getSnapshot().current, { ...after, serviceTier: 'priority' })
  await fastButton().onClick()
  assert.deepEqual(modelDraft.getSnapshot(), { serviceTier: 'default' })
  await fastButton().onClick()
  await picker.select(before)
  assert.deepEqual(modelDraft.getSnapshot(), { ...before, serviceTier: 'priority' })
  const previousCss = globalThis.CSS
  globalThis.CSS = { supports: () => true }
  t.after(() => { if (previousCss) globalThis.CSS = previousCss; else delete globalThis.CSS })
  const menu = speedControl().props
  assert.deepEqual(menu.items.map(item => item.id), ['default', 'priority', 'ultrafast'])
  assert.equal(menu.selectedId, 'priority')
  assert.equal(menu.anchor.props.children.props['aria-haspopup'], 'menu')
  await menu.onSelect('ultrafast')
  assert.deepEqual(modelDraft.getSnapshot(), { ...before, serviceTier: 'ultrafast' })
  await picker.select(fallback)
  assert.deepEqual(modelDraft.getSnapshot(), { ...fallback, serviceTier: 'default' })
  modelDraft.set({ ...after, reasoningEffort: 'medium' })
  await picker.select({ provider: before.provider, model: before.model })
  assert.deepEqual(modelDraft.getSnapshot(), { ...before, reasoningEffort: 'medium' })
  await picker.select(before)
  assert.deepEqual(modelDraft.getSnapshot(), before)
  await picker.select({ provider: fallback.provider, model: fallback.model })
  assert.deepEqual(modelDraft.getSnapshot(), fallback)
  assert.equal(codexRequests.length, 3)
})

test('混排权限读取和修改指向 Codex 原始线程，DSH 菜单及 General 设置继续使用原服务', async t => {
  const cached = { profileId: ':workspace', source: 'saved' }
  const selected = { profileId: ':read-only', source: 'runtime' }
  const projection = createSnapshotStore(undefined)
  const session = {
    permissionDraft: { ...createSnapshotStore(undefined), clear() {} },
    projections: { faceOf: () => projection },
    getSnapshot: () => ({ openState: 'open', live: { status: { type: 'idle' } } }),
    publishPermission: permission => projection.set({ permission }),
  }
  const catalog = createSnapshotStore({ selected: { id: rawId, cwd: '/codex' } })
  const dshCatalog = { options: [{ id: 'dsh-permission' }] }
  const readNative = async () => ({ ok: true, value: dshCatalog })
  const remote = { permissionPresets: { catalog: readNative } }
  const nativeRequests = []
  const native = { hooks: { permissionCatalog: createSnapshotStore(dshCatalog) },
    select: async target => { nativeRequests.push(target); return true } }
  function NativePermission() {}
  const picker = { locale: 'permission.access', inject: () => native, component: NativePermission }
  const general = { options: { id: 'permission' }, inject: () => native, component: NativePermission }
  const codexRequests = []
  const { ctx, registrations, signal } = controls(t, { session, remote,
    entries: { 'conversation.input.permission': picker, 'settings.general.group.display.item': general }, async fetch(url, request) {
      if (!request.method) {
        codexRequests.push([url.pathname, Object.fromEntries(url.searchParams)])
        return Response.json({ profiles: [{ id: ':read-only' }], permission: cached })
      }
      codexRequests.push([url.pathname, JSON.parse(request.body)])
      return Response.json({ permission: selected })
    } })
  installPermissions(ctx, catalog, signal, true)
  await new Promise(setImmediate)
  assert.strictEqual(remote.permissionPresets.catalog, readNative)
  assert.deepEqual((await remote.permissionPresets.catalog()).value, dshCatalog)
  assert.strictEqual(general.inject(), native)
  assert.strictEqual(general.component, NativePermission)
  assert.notStrictEqual(registrations.get('permission').inject().hooks.permission, native.hooks.permission)
  assert.strictEqual(picker.inject(rawId), native)
  assert.strictEqual(picker.component(native).type, NativePermission)
  assert.equal(await picker.inject(rawId).select('dsh-permission'), true)

  assert.deepEqual(projection.getSnapshot().permission, cached)
  const codex = picker.inject(displayId)
  assert.equal(await codex.select('read-only'), true)
  assert.deepEqual(projection.getSnapshot().permission, selected)
  const branch = picker.component({
    ...codex, useProjection: () => projection.getSnapshot(),
    usePermissionCatalog: read => read(codex.hooks.permissionCatalog.getSnapshot()),
    usePermissionDraft: read => read(codex.hooks.permissionDraft.getSnapshot()),
    useSession: read => read(session.getSnapshot()),
    useInput: read => read({ phase: 'plain', draft: '' }), t: key => key,
  })
  const nativePicker = branch.type(branch.props).children[0]
  assert.strictEqual(nativePicker.type, NativePermission)
  assert.deepEqual(nativePicker.props.useProjection('permissions'), { currentValue: 'read-only' })
  assert.deepEqual(nativeRequests, ['dsh-permission'])
  assert.deepEqual(codexRequests, [
    ['/api/codex/permissions', { threadId: rawId }],
    ['/api/codex/permission-action', { action: 'select', threadId: rawId, profileId: ':read-only' }],
  ])
})

test('Grok 新会话显示 Auto 并保留隐藏模型的当前值，不把它们加回可选目录', async t => {
  const id = 'grok:same'
  const acpConfigOptions = createSnapshotStore([])
  const session = { acpConfigOptions, getSnapshot: () => ({ blank: true }), setConfigOption: assert.fail }
  const picker = {
    inject: key => ({ directory: ctx.modelDirectories.directoryFor(key).store, load() {} }),
    component() {},
  }
  const { ctx, binding } = controls(t, { session, entries: { 'conversation.input.model': picker }, fetch: assert.fail })
  ctx.sessions.binding = key => key === id ? binding : undefined
  ctx.modelDirectories = { directoryFor: assert.fail }
  installAcpModelPicker(ctx, key => key === id)
  const directory = ctx.modelDirectories.directoryFor(id)
  const render = acpCapabilities => {
    const branch = picker.component({ ...picker.inject(id), useSession: read => read({ acpCapabilities }),
      t: (key, args) => args?.model ? [key, args.model] : key })
    return branch.type(branch.props).props.t
  }
  const model = { id: 'model', category: 'model', type: 'select', currentValue: 'default',
    options: [{ value: 'grok-4.7', name: 'Grok 4.7' }] }
  acpConfigOptions.set([model])
  for (const caps of [{ agentHost: true }, { grok: true }]) {
    const label = render(caps)
    assert.equal(label('trigger.fallback'), 'Auto')
    assert.deepEqual(label('trigger.selectAria'), ['trigger.aria', 'Auto'])
    assert.equal(label('menu.model'), 'menu.model')
  }
  assert.equal(render({ claude: true })('trigger.fallback'), 'trigger.fallback')
  assert.deepEqual(directory.store.getSnapshot().groups[0].models.map(item => item.id), ['grok-4.7'])
  assert.equal((await directory.select({ provider: id, model: 'default' })).ok, false)
  acpConfigOptions.set([{ ...model, currentValue: 'composer-2.5' }])
  assert.equal(render({ grok: true })('trigger.fallback'), 'composer-2.5')
  for (const currentValue of ['grok-4.7', undefined]) {
    acpConfigOptions.set([{ ...model, currentValue }])
    assert.equal(render({ agentHost: true })('trigger.fallback'), 'trigger.fallback')
  }
})

test('OpenCode 在 DSH 模型菜单保留提供方与完整模型别名，按原生 ID 更新变体，不误选隐藏模型', async t => {
  const id = 'work:ses_one'
  const sent = []
  const current = 'provider/alias/model'
  const choices = values => values.map(value => ({ name: value, value }))
  const model = { id: 'model', type: 'select', category: 'model', currentValue: current, options: choices([current, 'other/model']) }
  const variant = { id: 'variant', type: 'select', category: 'thought_level', currentValue: 'low', options: choices(['low', 'high']) }
  const acpConfigOptions = createSnapshotStore([model, variant])
  const state = { acpCapabilities: { opencode: true }, blank: false }
  const session = { acpConfigOptions, getSnapshot: () => state,
    async setConfigOption(key, value) { sent.push([key, value]); return { ok: true } } }
  const picker = { inject: () => ({ directory: directory.store, load() {} }), component() {} }
  const { ctx, binding } = controls(t, { session, entries: { 'conversation.input.model': picker }, fetch: assert.fail })
  ctx.sessions.binding = key => key === id ? binding : undefined
  ctx.modelDirectories = { directoryFor: assert.fail }
  installAcpModelPicker(ctx, key => key === id)
  const directory = ctx.modelDirectories.directoryFor(id)
  assert.deepEqual(directory.store.getSnapshot().current, { provider: id, model: current, reasoningEffort: 'low' })
  assert.equal((await directory.select({ provider: id, model: current, reasoningEffort: 'high' })).ok, true)
  assert.equal((await directory.select({ provider: id, model: 'other/model' })).ok, true)
  const hidden = 'provider/hidden/model'
  acpConfigOptions.set([{ ...model, currentValue: hidden }])
  const branch = picker.component({ ...picker.inject(id), useSession: read => read(state), t: key => key })
  assert.equal(branch.type(branch.props).props.t('trigger.fallback'), hidden)
  assert.equal((await directory.select({ provider: id, model: hidden })).ok, false)
  assert.deepEqual(sent, [['variant', 'high'], ['model', 'other/model']])
})

test('ACP 权限菜单使用当前会话的选项和原生确认标识，切换写回 Agent 值', async t => {
  const sent = []
  const acpConfigOptions = createSnapshotStore([])
  const session = { acpConfigOptions, async setConfigOption(...args) { sent.push(args); return { ok: true } } }
  const original = { select: () => assert.fail('ACP 不应提交原生 DSH 权限命令') }
  function Native() {}
  const picker = { locale: 'permission.access', inject: () => original, component: Native }
  const { ctx } = controls(t, { entries: { 'conversation.input.permission': picker }, fetch: () => assert.fail() })
  const id = 'claude:same'
  ctx.sessions.binding = key => key === id ? { session } : undefined
  installAcpPermissionPicker(ctx, key => key === id)
  for (const key of [rawId, displayId]) {
    assert.strictEqual(picker.inject(key), original)
    assert.equal(picker.component(original).type, Native)
  }
  const branch = picker.component({ ...picker.inject(id), useSession: read => read({}) })
  const render = () => branch.type(branch.props)
  acpConfigOptions.set([{ id: 'mode', category: 'mode', type: 'select', options: [{ value: 'plan' }] }])
  assert.equal(render(), null)
  const mode = { id: 'access', type: 'select', permissionAgent: 'claude', currentValue: 'acceptEdits',
    options: ['acceptEdits', 'auto', 'bypassPermissions'].map(value => ({ value })) }
  acpConfigOptions.set([mode])
  const view = render().props.children[0]
  assert.equal(view.type, Native)
  const choices = view.props.usePermissionCatalog(state => state.value.options)
  assert.deepEqual(choices.map(item => item.value), ['acp:acceptEdits', 'auto', 'danger-full-access'])
  assert.equal(view.props.useProjection('permissions').currentValue, 'acp:acceptEdits')
  await view.props.select('danger-full-access')
  assert.deepEqual(sent, [['access', 'bypassPermissions']])
  acpConfigOptions.set([{ ...mode, options: [{ value: 'acceptEdits' }] }])
  assert.equal(await render().props.children[0].props.select('danger-full-access'), false)
  assert.equal(sent.length, 1)
  const grok = { id: 'grok-approval', type: 'select', permissionAgent: 'grok', currentValue: 'always-approve',
    options: [{ value: 'always-approve' }] }
  acpConfigOptions.set([grok])
  assert.equal(render().props.children[0].props.useProjection().currentValue, 'requested')
  acpConfigOptions.set([{ ...grok, confirmed: true }])
  assert.equal(render().props.children[0].props.useProjection().currentValue, 'danger-full-access')
})

test('只读 ACP 历史直接加载权限，不预设授权或发送消息，未知来源不把工作模式当成权限', async t => {
  const acpConfigOptions = createSnapshotStore([])
  const history = { acpManagement: { attached: false }, acpCapabilities: { loadSession: true } }
  let loads = 0
  const session = { acpConfigOptions, async loadConfigOptions() {
    loads++
    acpConfigOptions.set([{ id: 'mode', category: 'mode', permissionAgent: 'antigravity', type: 'select',
      currentValue: 'default', options: [{ value: 'default' }, { value: 'accept-edits' }] }])
  } }
  function Native() {}
  const picker = { locale: 'permission.access', inject: () => ({}), component: Native }
  const { ctx } = controls(t, { entries: { 'conversation.input.permission': picker }, fetch: () => assert.fail() })
  ctx.sessions.binding = () => ({ session })
  installAcpPermissionPicker(ctx, () => true)
  const branch = picker.component({ ...picker.inject('agy:s'), useSession: read => read(history) })
  const render = () => branch.type(branch.props)
  assert.equal(render(), null)
  history.acpCapabilities.antigravity = true
  const load = render().props.children[0]
  assert.equal(load.props.children, 'loadPermissions')
  assert.equal(loads, 0)
  await load.props.onClick()
  assert.equal(loads, 1)
  const selector = render().props.children[0]
  assert.equal(selector.type, Native)
  assert.deepEqual(selector.props.usePermissionCatalog(state => state.value.options).map(option => option.id), ['default', 'accept-edits'])
})

test('混排轨迹只读取 Codex 来源的事件投影', t => {
  function NativeTrajectory() {}
  const native = { t: key => key }
  const slot = { options: { id: 'trajectory' }, component: NativeTrajectory, inject: () => native }
  const { ctx, binding } = controls(t, {
    entries: { 'conversation.view': slot }, fetch(url) { assert.fail(`意外的网络请求 ${url}`) },
  })
  let codexReads = 0
  binding.eventSource = createSnapshotStore({ hasMore: false, readCodexTrajectory() {
    codexReads++
    return { firstTurn: 1, locateTool: () => undefined }
  } })
  const bindingFor = ctx.sessions.binding
  ctx.sessions.binding = id => {
    assert.equal(id, displayId)
    return bindingFor(id)
  }
  installTurnViews(ctx, true)
  assert.strictEqual(slot.inject(rawId), native)
  assert.strictEqual(slot.component(native).type, NativeTrajectory)
  const adapted = slot.component(slot.inject(displayId))
  const view = adapted.type(adapted.props)
  assert.equal(codexReads, 1)
  assert.equal(view.props.labelTurn(1).compact, '#1')
})

test('OpenCode 永久删除确认写明子会话影响，取消不投递，确认只删除当前来源的原生 ID', async () => {
  const actions = []
  const registered = new Map()
  const source = {
    connection: 'opencode', capabilities: createSnapshotStore({ opencode: true, sessionCapabilities: { delete: {} } }),
    sessions: { deleteSession(id) { actions.push(id) } },
  }
  const sessionId = 'work:ses123'
  const sessions = { acpSession: id => id === sessionId ? { source, raw: 'ses123' } : undefined }
  const remoteAccess = { source: () => createSnapshotStore(true) }
  let labels
  const t = (key, values) => labels[key].replace('{title}', values?.title)
  installArchiveView({
    get: key => ({ sessions, remoteAccess })[key], inject() {}, effect: run => run(),
    locale: { register: (_, copy) => { labels = copy.zh } },
    slots: {
      inject: (_, add) => add(),
      register: (options, component) => registered.set(options.id, { ...options, component }),
    },
  }, assert.fail, () => undefined)
  const menu = registered.get('codex-delete-session')
  const overlay = registered.get('codex-delete-session-confirm')
  const { hooks, ...actionsForDialog } = overlay.inject()
  const current = () => overlay.component({ ...actionsForDialog, t, useDeleteRequest: read => read(hooks.deleteRequest.getSnapshot()) })
  const select = () => {
    const item = menu.component({ ...menu.inject(), sessionId, displayTitle: '原生会话', t, useMenuOpenState: () => [true, () => {}] })
    item.type(item.props).props.onSelect()
    const confirmation = current()
    return confirmation.type(confirmation.props).props
  }
  const opened = select()
  assert.match(opened.description, /永久删除「原生会话」及其子代理会话的历史/)
  opened.onClose()
  assert.equal(current(), null)
  assert.deepEqual(actions, [])
  await select().footer.props.children[1].props.onClick()
  assert.deepEqual(actions, ['ses123'])
  assert.equal(current(), null)
})
