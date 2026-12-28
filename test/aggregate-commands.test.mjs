import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { patchedDshSource } from '../scripts/patched-dsh-source.mjs'
import { createAggregateDraftPicker } from '../src/client/native-dsh/aggregate-draft-picker.js'

const fixtures = {
  '@deepseek-ai/dsh-client-store': `export function createSnapshotStore(initial) {
    let value = initial
    return { getSnapshot: () => value, subscribe: () => () => {}, set(next) { value = next },
      update(edit) { const next = structuredClone(value); edit(next); value = next } }
  }`,
  '@deepseek-ai/dsh-client-ui-primitives': `export const Button = 'button', Input = 'input', Modal = 'modal', PathLabel = 'path', Pill = 'pill', Toast = 'toast',
    Tooltip = 'tooltip', IconCloseOutlineRegular = 'icon', IconGoalOutlineRegular = 'icon', IconWarningOutlineRegular = 'icon',
    IconCodeOutlineRegular = 'icon', IconDownloadOutlineRegular = 'icon', IconEditOutlineRegular = 'icon',
    IconFlatListOutlineRegular = 'icon', IconInfoOutlineRegular = 'icon', IconNewChatOutlineRegular = 'icon', IconPlanOutlineRegular = 'icon',
    IconSearchOutlineRegular = 'icon', IconCopyOutlineRegular = 'icon', IconCloseCircleFillRegular = 'icon',
    Menu = 'menu', Switch = 'switch', Checkbox = 'checkbox', StateDot = 'dot', InlineEditor = 'editor',
    CodeBlock = 'code', DiffBlock = 'diff', DisclosureRow = 'row', FileTypeIcon = 'icon', fileSizeText = String,
    IconCheckOutlineRegular = 'icon', IconChevronDownOutlineRegular = 'icon', IconChevronUpOutlineRegular = 'icon',
    IconInspectOutlineRegular = 'icon', IconQueueOutlineRegular = 'icon', IconSendOutlineRegular = 'icon', IconTrashOutlineRegular = 'icon',
    IconCompactOutlineRegular = 'icon', IconPaperPlaneOutlineRegular = 'icon', PermissionIconFullAccessRegular = 'icon';
    export const writeClipboard = async () => true`,
  react: `export const createElement = (type, props) => ({ type, props }), useEffect = run => run(), useId = () => 'fixture', useRef = current => ({ current }),
    useState = value => [value, () => {}], useSyncExternalStore = (_subscribe, snapshot) => snapshot(),
    useMemo = read => read(), useCallback = fn => fn, useLayoutEffect = () => {}`,
  'react/jsx-runtime': `export const Fragment = 'fragment', jsx = (type, props) => ({ type, props }), jsxs = jsx`,
  './antigravity-tool-rows.jsx': 'export function installAntigravityToolRows() {}',
  './antigravity-artifacts.jsx': 'export function installAntigravityArtifacts() {}',
}
const { outputFiles } = await build({
  stdin: {
    contents: `export { Context } from '@deepseek-ai/cordis'
      export { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
      export { CommandUiRuntime } from '@deepseek-ai/dsh-client-ui-commands/src/client/service.ts'
      export { installCommands } from './src/client/native-dsh/commands.jsx'
      export { installAcpControls } from './src/client/native-acp/controls.jsx'
      export { codexNativeSessionId } from './src/client/native-dsh/codex-session-id.js'`,
    resolveDir: process.cwd(),
  },
  jsx: 'automatic', platform: 'node', format: 'esm', bundle: true, write: false,
  loader: { '.module.css': 'empty' },
  plugins: [await patchedDshSource('@deepseek-ai/dsh-client-ui-conversation', './dsh-queue.patch'), { name: 'headless-ui', setup(builder) {
    builder.onResolve({ filter: /^\.\/antigravity-(artifacts|tool-rows)\.jsx$/ },
      input => ({ path: input.path, namespace: 'headless-ui' }))
    builder.onResolve({ filter: /^(react|react\/jsx-runtime|@deepseek-ai\/dsh-client-(store|ui-primitives(\/client)?))$/ },
      input => ({ path: input.path.replace(/\/client$/, ''), namespace: 'headless-ui' }))
    builder.onLoad({ filter: /.*/, namespace: 'headless-ui' }, input => ({ contents: fixtures[input.path] }))
  } }],
})
const { Context, CommandUiRuntime, installCommands, installAcpControls, codexNativeSessionId, createSnapshotStore } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text + '\n//# sourceURL=aggregate-commands-fixture.mjs').toString('base64')}`)

async function setup(t, agent) {
  let slash
  const menu = new Map()
  const registrations = new Map()
  const directoryCalls = []
  const executeCalls = []
  const requestCalls = []
  const startSession = t.mock.fn()
  const consumed = []
  const id = 'same'
  const external = 'codex:same'
  const state = { openState: 'open', goalRevision: 7, goal: { objective: 'previous', createdAt: 12, status: 'active' } }
  const original = { onPause: () => 'DSH 原生暂停', hooks: {} }
  const dock = { options: { id: 'goal' }, inject: () => original, component: function NativeGoal() {} }
  const queue = { options: { id: 'queue' }, inject: () => original, component: function NativeQueue() {} }
  const nativePlan = { locale: 'plan', options: {}, inject: () => original, component: function NativePlan() {} }
  const originalDocument = globalThis.document
  globalThis.document = { baseURI: 'http://dsh.test/', createElement: () => ({ remove() {} }), head: { append() {} } }
  t.after(() => { globalThis.document = originalDocument })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requestCalls.push([url.pathname, options?.body ? JSON.parse(options.body) : url.searchParams.get('threadId')])
    return options?.body ? Response.json({ goal: { ...state.goal, status: 'paused' } }) : new Response('# Codex')
  })
  const root = new Context()
  const page = root.plugin(ctx => {
    const commands = {
      async list(sessionId) {
        directoryCalls.push(sessionId)
        return { ok: true, value: [
          { name: 'goal', description: '目标', input: { hint: '[objective]', attachments: true } },
          { name: 'plan', description: '计划', input: { hint: '[message]', attachments: true } },
          { name: 'export', description: 'DSH 导出' },
        ] }
      },
      async execute(...args) { executeCalls.push(args); return { ok: true, value: { result: { kind: 'success' } } } },
    }
    const projection = { getSnapshot: () => undefined, subscribe: () => () => {} }
    const codexSession = {
      sessionId: external, getSnapshot: () => state, subscribe: () => () => {},
      goalDraft: { getSnapshot: () => undefined },
      projections: { faceOf: () => projection }, publishGoal(goal) { state.goal = goal },
    }
    const bindings = new Map([[id, { session: { getSnapshot: () => state } }], [external, { session: codexSession, ctx }]])
    if (agent) bindings.set(agent.sessionId, { session: agent, ctx })
    const sessions = { binding: sessionId => bindings.get(sessionId), scope: sessionId => bindings.get(sessionId)?.ctx,
      subagentAddress: () => undefined,
      list: { getSnapshot: () => ({ byId: { [external]: { displayTitle: 'Codex' } } }) },
      using: (sessionId, _options, action) => action({ binding: bindings.get(sessionId) }),
    }
    ctx.provide('inputTriggers', { registerSource(source) { slash = source; return () => {} } })
    ctx.provide('sessions', sessions)
    ctx.provide('remote', { $on() {}, commands })
    ctx.provide('remote.commands', commands)
    ctx.provide('conversation', {})
    ctx.provide('uiWorkspace', { startSession })
    ctx.on('slash/input-consume-token', ({ guard }) => { consumed.push(guard) })
    ctx.provide('contextMenus', { register(item) { menu.set(item.id, item); return () => menu.delete(item.id) } })
    ctx.provide('remoteAccess', {
      source: () => ({ getSnapshot: () => true }),
      whenAccess(action, register) { if (action === 'session/create') return ctx.effect(register) },
    })
    ctx.provide('locale', { bind: () => key => key, register: () => () => {} })
    ctx.provide('slots', {
      entries: name => name === 'conversation.input.dock' ? [dock, queue] : name === 'conversation.input.plan' ? [nativePlan] : [],
      inject(_name, register) { const registration = register(); if (registration?.next) [...registration] },
      register(options, component) { registrations.set(options.id ?? options.name, { ...options, component }); return () => {} },
    })
    ctx.plugin(CommandUiRuntime)
    const picker = createAggregateDraftPicker([{ id: 'dsh' }, { id: 'codex' }], {
      sessions, sessionIdentity: sessionId => ({ sourceId: sessionId === external ? 'codex' : 'dsh' }),
    }, createSnapshotStore(undefined))
    installCommands(ctx, codexNativeSessionId, picker)
    if (agent) {
      ctx.provide('uiSession', { provide() {}, registerPendingInteraction() {} })
      installAcpControls(ctx, id => id === agent.sessionId)
    }
  })
  await page
  t.after(() => page.dispose())
  return { slash, dock, queue, nativePlan, original, directoryCalls, executeCalls, requestCalls, menu, registrations, state, id, external,
    startSession, consumed, commandUi: page.ctx.get('commandUi') }
}

test('聚合页的 /new 和 /clear 以当前 Codex 来源新建会话，保留其他来源的命令处理', async t => {
  const { slash, id, external, startSession, consumed, executeCalls, requestCalls } = await setup(t)
  const target = { sessionId: external }
  const rows = await slash.candidates(target, { query: '', position: 'leading', signal: t.signal })
  const enter = (session, text) => slash.matchEnter(session, text, t.signal, { attachments: 0 })
  for (const name of ['new', 'clear']) {
    assert.equal(rows.filter(row => row.name === name).length, 1)
    assert.equal(await enter(target, '/' + name), 'handled')
    assert.equal(await enter(target, '/' + name + ' 正文'), undefined)
    assert.equal(await enter({ sessionId: id }, '/' + name), undefined)
  }
  assert.deepEqual(consumed, [{ kind: 'bare-token', token: '/new' }, { kind: 'bare-token', token: '/clear' }])
  assert.deepEqual(startSession.mock.calls.map(call => call.arguments), [
    [undefined, { agentPreset: 'harness:codex' }], [undefined, { agentPreset: 'harness:codex' }],
  ])
  assert.deepEqual([executeCalls, requestCalls], [[], []])
})

test('同 ID 的 DSH 命令从原目录领取并执行，Codex 菜单使用自己的命令', async t => {
  const { slash, directoryCalls, executeCalls, registrations, id, external } = await setup(t)
  const signal = new AbortController().signal
  const options = { query: '', position: 'leading', signal }
  const dsh = await slash.candidates({ sessionId: id }, options)
  const codex = await slash.candidates({ sessionId: external }, options)
  assert.deepEqual(directoryCalls, [id])
  assert.equal(dsh.find(candidate => candidate.name === 'plan').hint, '[message]')
  assert.equal(dsh.some(candidate => candidate.name === 'review'), false)
  assert.equal(codex.filter(candidate => candidate.name === 'plan').length, 1)
  assert.equal(codex.some(candidate => candidate.name === 'review'), true)
  for (const command of ['goal', 'plan']) {
    const request = slash.matchSpace({ sessionId: id }, '/' + command)
    const restored = await slash.matchClaim({ sessionId: id }, '/' + command, signal)
    assert.equal(restored.name, command)
    assert.equal((await request.claim.submit('实际参数', {}, [])).kind, 'success')
  }
  assert.deepEqual(executeCalls, [[id, '/goal 实际参数', []], [id, '/plan 实际参数', []]])
  assert.equal(registrations.get('codex-command-details').inject(id).controls, undefined)
})

test('OpenCode 的 /plan 切换实际 Agent，压缩和原生命令分别投递，不发送到 DSH 或 Codex', async t => {
  const target = { sessionId: 'work:same' }
  const actions = []
  const mode = { id: 'mode', category: 'mode', type: 'select', currentValue: 'plan',
    options: [{ value: 'build' }, { value: 'plan' }] }
  const state = { acpCapabilities: { opencode: true }, commands: [{ name: 'compact' }, { name: 'review', input: { hint: '' } }] }
  const { slash, commandUi, directoryCalls, executeCalls, requestCalls } = await setup(t, {
    ...target, getSnapshot: () => state, acpConfigOptions: { getSnapshot: () => [mode] },
    setConfigOption(id, value) { actions.push([id, value]); mode.currentValue = value; return { ok: true } },
    manage(input) { actions.push(input) },
    prompt(content) { actions.push(content); return { ok: true } },
  })
  const commands = await slash.candidates(target, { query: '', position: 'leading', signal: t.signal })
  for (const name of ['compact', 'plan', 'review']) assert.equal(commands.filter(item => item.name === name).length, 1)
  assert.equal(commands.some(item => item.name === 'feedback'), false)
  for (const line of ['/plan', '/plan', '/compact', '/review 参数']) {
    assert.equal((await commandUi.execute(target, line)).kind, 'success')
  }
  assert.equal((await commandUi.execute(target, '/compact 别丢消息')).kind, 'error')
  mode.options = [{ value: 'plan' }]
  assert.equal((await commandUi.execute(target, '/plan')).kind, 'error')
  assert.deepEqual(actions, [['mode', 'build'], ['mode', 'plan'], { operation: 'compact' }, [{ type: 'text', text: '/review 参数' }]])
  assert.deepEqual([directoryCalls, executeCalls, requestCalls], [[], [], []])
})

test('OpenCode 的 /status 只在打开已连接会话的状态弹窗时查询上下文', async t => {
  let dialog, reads = 0
  const target = { sessionId: 'work:same' }
  const state = { acpCapabilities: { opencode: true }, acpManagement: { opencode: true, attached: false } }
  const { commandUi, registrations } = await setup(t, {
    ...target, getSnapshot: () => state, acpConfigOptions: { getSnapshot: () => [] },
    commandDialog: { set: value => { dialog = value }, getSnapshot: () => dialog },
    async readStatus(signal) { signal.throwIfAborted(); reads++; return { context: { used: 120, total: 1000 } } },
  })
  const slot = registrations.get('acp-command-details')
  const render = () => {
    const view = slot.component({ ...slot.inject(target.sessionId), t: key => key })
    const status = view.type(view.props).props.children
    return status.type(status.props)
  }
  assert.equal((await commandUi.execute(target, '/status')).kind, 'success')
  assert.equal(dialog, 'status')
  render()
  assert.equal(reads, 0)
  state.acpManagement.attached = true
  render()
  assert.equal(reads, 1)
})

test('OpenCode 队列只开放撤回与转插话，待确认时隐藏编辑，其他来源沿用原生队列', async t => {
  const { queue } = await setup(t, { sessionId: 'work:same' })
  const state = { acpCapabilities: { opencode: true }, pendingSubmissions: [], running: true, subagent: null }
  const actions = []
  const rows = [{ id: 'inq_one', content: [{ type: 'text', text: '下一轮' }], source: { kind: 'user', rpcId: 'request' } }]
  const props = { useSession: read => read(state), useProjection: () => ({ 'next-turn': rows }), t: key => key,
    renderFactorySlot: (_, column) => column.text, updateQueue: (id, action) => actions.push([id, action.kind]) }
  function buttons(node) {
    if (Array.isArray(node)) return node.flatMap(buttons)
    if (!node?.props) return []
    if (node.type === 'button') return [node.props]
    return buttons(node.props.children)
  }
  function render() {
    const result = queue.component(props)
    return buttons(result.type(result.props))
  }
  const shown = render()
  assert.deepEqual(shown.map(row => row['aria-label']), ['queue.remove', 'queue.steer'])
  const { type: QueueDock } = queue.component(props)
  assert.deepEqual(buttons(QueueDock(props)).map(row => row['aria-label']), ['queue.edit', 'queue.remove', 'queue.steer'])
  for (const row of shown) row.onClick()
  assert.deepEqual(actions, [['inq_one', 'remove'], ['inq_one', 'steer']])
  rows.length = 0
  state.pendingSubmissions = [{ requestId: 'new', placement: 'queued', text: '待确认', attachments: [] }]
  assert.deepEqual(render().map(row => [row['aria-label'], row.disabled]), [['queue.remove', true], ['queue.steer', true]])
  state.acpCapabilities = { agentHost: true }
  assert.equal(queue.component(props).type.name, 'NativeQueue')
})

test('原生 Goal 注入保持原对象，Codex 目标和 Markdown 请求只使用绑定对应的原生线程', async t => {
  const { dock, nativePlan, original, menu, id, external, requestCalls, state } = await setup(t)
  assert.strictEqual(dock.inject(id), original)
  assert.strictEqual(nativePlan.inject(id), original)
  assert.deepEqual(menu.get('codex.export').resolve({ sessionId: id }), [])
  const dockProps = dock.inject(external)
  const element = dock.component({ ...dockProps, useSession: project => project(state) })
  const rendered = element.type(element.props)
  assert.equal((await rendered.props.children.props.onPause()).ok, true)
  assert.equal(state.goal.status, 'paused')
  const copy = menu.get('codex.export').resolve({ sessionId: external }).find(action => action.id === 'copy')
  await copy.run()
  assert.deepEqual(requestCalls, [
    ['/api/codex/command-action', { threadId: id, action: 'goal-pause', expectedGoal: { objective: 'previous', createdAt: 12 } }],
    ['/api/codex/session-export', id],
  ])
})
