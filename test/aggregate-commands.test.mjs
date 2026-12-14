import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const fixtures = {
  '@deepseek-ai/dsh-client-store': `export function createSnapshotStore(initial) {
    let value = initial
    return { getSnapshot: () => value, subscribe: () => () => {}, set(next) { value = next },
      update(edit) { const next = structuredClone(value); edit(next); value = next } }
  }`,
  '@deepseek-ai/dsh-client-ui-primitives': `export const Button = 'button', Input = 'input', Modal = 'modal', PathLabel = 'path', Pill = 'pill', Toast = 'toast',
    Tooltip = 'tooltip', IconCloseOutlineRegular = 'icon', IconGoalOutlineRegular = 'icon', IconWarningOutlineRegular = 'icon',
    IconCodeOutlineRegular = 'icon', IconDownloadOutlineRegular = 'icon', IconEditOutlineRegular = 'icon',
    IconFlatListOutlineRegular = 'icon', IconInfoOutlineRegular = 'icon', IconPlanOutlineRegular = 'icon',
    IconSearchOutlineRegular = 'icon', IconCopyOutlineRegular = 'icon', IconCloseCircleFillRegular = 'icon',
    IconCompactOutlineRegular = 'icon', IconPaperPlaneOutlineRegular = 'icon', PermissionIconFullAccessRegular = 'icon';
    export const writeClipboard = async () => true`,
  react: `export const createElement = (type, props) => ({ type, props }), useEffect = () => {}, useId = () => 'fixture', useRef = current => ({ current }),
    useState = value => [value, () => {}], useSyncExternalStore = (_subscribe, snapshot) => snapshot()`,
  'react/jsx-runtime': `export const Fragment = 'fragment', jsx = (type, props) => ({ type, props }), jsxs = jsx`,
}
const { outputFiles } = await build({
  stdin: {
    contents: `export { Context } from '@deepseek-ai/cordis'
      export { CommandUiRuntime } from '@deepseek-ai/dsh-client-ui-commands/src/client/service.ts'
      export { installCommands } from './src/client/native-dsh/commands.jsx'
      export { codexNativeSessionId } from './src/client/native-dsh/codex-session-id.js'`,
    resolveDir: process.cwd(),
  },
  jsx: 'automatic', platform: 'node', format: 'esm', bundle: true, write: false,
  plugins: [{ name: 'headless-ui', setup(builder) {
    builder.onResolve({ filter: /^(react|react\/jsx-runtime|@deepseek-ai\/dsh-client-(store|ui-primitives(\/client)?))$/ },
      input => ({ path: input.path.replace(/\/client$/, ''), namespace: 'headless-ui' }))
    builder.onLoad({ filter: /.*/, namespace: 'headless-ui' }, input => ({ contents: fixtures[input.path] }))
  } }],
})
const { Context, CommandUiRuntime, installCommands, codexNativeSessionId } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text + '\n//# sourceURL=aggregate-commands-fixture.mjs').toString('base64')}`)

async function setup(t) {
  let slash
  const menu = new Map()
  const registrations = new Map()
  const directoryCalls = []
  const executeCalls = []
  const requestCalls = []
  const id = 'same'
  const external = 'codex:same'
  const state = { openState: 'open', goalRevision: 7, goal: { objective: 'previous', createdAt: 12, status: 'active' } }
  const original = { onPause: () => 'DSH 原生暂停', hooks: {} }
  const dock = { options: { id: 'goal' }, inject: () => original, component: function NativeGoal() {} }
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
    const sessions = { binding: sessionId => bindings.get(sessionId), subagentAddress: () => undefined,
      list: { getSnapshot: () => ({ byId: { [external]: { displayTitle: 'Codex' } } }) },
      using: (sessionId, _options, action) => action({ binding: bindings.get(sessionId) }),
    }
    ctx.provide('inputTriggers', { registerSource(source) { slash = source; return () => {} } })
    ctx.provide('sessions', sessions)
    ctx.provide('remote', { $on() {}, commands })
    ctx.provide('remote.commands', commands)
    ctx.provide('conversation', {})
    ctx.provide('contextMenus', { register(item) { menu.set(item.id, item); return () => menu.delete(item.id) } })
    ctx.provide('remoteAccess', { source: () => ({ getSnapshot: () => true }) })
    ctx.provide('locale', { bind: () => key => key, register: () => () => {} })
    ctx.provide('slots', {
      entries: name => name === 'conversation.input.dock' ? [dock] : name === 'conversation.input.plan' ? [nativePlan] : [],
      inject(_name, register) { const registration = register(); if (registration?.next) [...registration] },
      register(options, component) { registrations.set(options.id ?? options.name, { ...options, component }); return () => {} },
    })
    ctx.plugin(CommandUiRuntime)
    installCommands(ctx, codexNativeSessionId, true)
  })
  await page
  t.after(() => page.dispose())
  return { slash, dock, nativePlan, original, directoryCalls, executeCalls, requestCalls, menu, registrations, state, id, external }
}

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
