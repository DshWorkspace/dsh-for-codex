import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import pkg from '../package.json' with { type: 'json' }
import { saveModeHandoff } from '../src/shared/web-mode-handoff.js'

const source = new URL('../src/client/web-mode.jsx', import.meta.url)

async function loadControls() {
  const stubs = {
    react: `export const useCallback = fn => fn, useSyncExternalStore = (_subscribe, read) => read(), useRef = value => ({ current: value }),
      useLayoutEffect = () => {}, useEffect = () => {}, useId = () => 'field', useState = initial => [initial, () => {}]`,
    'react/jsx-runtime': `export const Fragment = Symbol(), jsx = (type, props) => ({ type, props }), jsxs = jsx`,
    '@deepseek-ai/dsh-client-store': `export function createSnapshotStore(value) {
      return { getSnapshot: () => value, subscribe: () => () => {}, set(next) { value = next } }
    }`,
    '@deepseek-ai/dsh-client-ui-primitives': `export const Switch = 'switch', Button = 'button', Modal = 'modal', Menu = 'menu',
      Input = 'input', RiskConfirmation = 'warning', Toast = 'toast', IconApiOutlineMedium = 'icon', IconPlusOutlineRegular = 'icon',
      FishLogo = 'fish-logo', BrandWordmark = 'official-wordmark', IconChevronDownOutlineRegular = 'chevron', IconAgentPresetOutlineRegular = 'agent-mark',
      FISH_LOGO_PATH = 'M0 0', FISH_LOGO_VIEWBOX = { width: 23.16, height: 17.04 }`,
  }
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (stubs[specifier]) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}` }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
      if (url.startsWith(new URL('../assets/', import.meta.url).href) && url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(url)}` }
      }
      if (!url.startsWith(new URL('../src/client/', import.meta.url).href) || !url.endsWith('.jsx')) return next(url, context)
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'jsx', jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try { return { ...await import(source), ...await import('../src/client/native-acp/settings.jsx') } } finally { hook.deregister() }
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (typeof node?.type === 'function') return elements(node.type(node.props))
  return [node, ...Object.values(node?.props ?? {}).filter(value => value?.type || Array.isArray(value)).flatMap(elements)]
}

function fixture(t) {
  const registration = new Map()
  const workspace = { component: props => ({ type: 'workspace', props }) }
  const component = workspace.component
  const forms = []
  const navigations = []
  const installers = []
  let copy
  const globals = {
    document: {
      baseURI: 'https://dsh.test/profile/',
      querySelector: () => null,
      body: { append() {} },
      createElement(type) { return { type, children: [], append(child) { this.children.push(child) }, submit() { forms.push(this) } } },
    },
    window: { addEventListener() {}, location: { search: '?mode=dsh', assign: url => navigations.push(url) } },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  const ctx = {
    effect(install) { installers.push(install()) },
    get() {},
    inject() {},
    locale: { register(_locale, dictionaries) { copy = dictionaries.zh }, bind: () => key => copy[key],
      getSnapshot: () => 'zh', subscribe: () => () => {} },
    slots: {
      subscribe: () => () => {},
      entries: slot => slot === 'sidebar.workspaces' ? [workspace] : [],
      entriesOfSlot: slot => slot === 'sidebar.workspaces' ? [workspace] : [],
      inject(_slot, install) { return install() },
      register(options, render) { registration.set(options.name, { options, render }) },
    },
  }
  return { ctx, forms, navigations, workspace, component, registration, copy: () => copy, undo: () => installers.reverse().forEach(fn => fn?.()) }
}

const coexist = { mode: 'dsh', available: true, coexist: true, exclusive: false, defaultMode: 'dsh' }
const acpAgents = [{ id: 'work-grok', name: 'Agent', brand: 'grok' }, { id: 'personal', name: 'Agent' }]
const modeMenu = panel => panel().find(node => node?.type === 'menu')
const modeTrigger = panel => panel().find(node => node?.props?.['aria-haspopup'] === 'menu')

test('OpenCode 来源设置显式切换原生服务，只有 ACP 显示启动参数和 MCP 注入', async t => {
  const { installAcpSettings } = await loadControls()
  const { ctx, registration, copy } = fixture(t)
  installAcpSettings(ctx, t.signal)
  const { options, render } = registration.get('settings.section')
  const props = options.inject()
  const changes = []
  props.requests.mutate = patch => changes.push(patch)
  function panel(connection) {
    const agent = { id: 'work', command: '/opt/Open Code/opencode', name: 'Work', enabled: true, connection,
      args: ['acp'], mcpServerNames: ['legacy'], envKeys: ['OPENCODE_CONFIG'] }
    props.store.set({ view: { agents: [agent] } })
    return elements(render({ ...props, t: key => copy()[key] }))
  }
  const toggle = view => view.find(node => node?.type === 'switch' && node.props.label === copy().opencode).props
  const labels = view => view.filter(node => node?.type === 'label').map(node => node.props.children)
  const native = panel('opencode')
  assert.ok(modeMenu(() => native).props.items.some(item => item.id === 'opencode' && item.label === 'OpenCode'))
  assert.ok(native.some(node => node?.props?.children === copy().opencodeService))
  assert.equal(toggle(native).checked, true)
  assert.deepEqual(labels(native).slice(0, 3), [copy().name, copy().command, 'OPENCODE_CONFIG'])
  toggle(native).onChange(false)
  const legacy = panel()
  assert.equal(toggle(legacy).checked, false)
  assert.deepEqual(labels(legacy).slice(2, 5), [copy().arguments, copy().mcpServers + ' · legacy', 'OPENCODE_CONFIG'])
  toggle(legacy).onChange(true)
  assert.deepEqual(changes, ['acp', 'opencode'].map(connection => ({ action: 'update', id: 'work', connection })))
})

test('侧栏等待状态只保留原生橙点和读屏说明，行尾沿用时间', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, workspace, undo } = fixture(t)
  installWebMode(ctx, { ...coexist, mode: 'aggregate' })
  const translate = (key, values) => key === 'time.minutes' ? values.n + '分钟' : key
  const panel = elements(workspace.component({ wide: true, t: translate }))
  const { t: text } = panel.find(node => node?.type === 'workspace').props
  for (const kind of ['answer', 'approval', 'planReview']) {
    assert.equal(text('status.compact.' + kind), undefined)
  }
  for (const key of ['status.waitingAnswer', 'status.waitingApproval', 'status.planReview', 'status.running']) {
    assert.equal(text(key), translate(key))
  }
  assert.equal(text('time.minutes', { n: 3 }), '3分钟')
  undo()
})

test('共存时菜单按来源排序，保存默认入口后直接切换到选中的 ACP', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, forms, navigations, workspace, component, undo } = fixture(t)
  const writes = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!init.method) return Response.json({ ...coexist, acpAgents })
    writes.push({ pathname: new URL(url).pathname, payload: JSON.parse(init.body) })
    return Response.json({ ...coexist, acpAgents, defaultMode: 'acp:personal' })
  })
  installWebMode(ctx, { ...coexist, acpAgents, defaultMode: 'codex' })
  const panel = () => elements(workspace.component({ wide: true, session: 'dsh-session' }))
  assert.equal(modeMenu(panel).props.selectedId, 'dsh')
  assert.deepEqual(modeMenu(panel).props.items.map(({ id }) => id), ['aggregate', 'dsh', 'codex', 'acp:work-grok', 'acp:personal'])
  assert.equal(modeTrigger(panel).props['aria-label'], 'Web 模式：DeepSeek Harness')
  modeTrigger(panel).props.onClick({ currentTarget: {} })
  assert.equal(modeMenu(panel).props.open, true)
  await modeMenu(panel).props.onSelect('acp:personal')
  assert.deepEqual(writes, [{ pathname: '/profile/api/codex/web-mode', payload: { defaultMode: 'acp:personal', keepPage: true } }])
  assert.equal(new URL(navigations[0]).searchParams.get('mode'), 'acp:personal')
  assert.equal(panel().find(node => node?.type === 'workspace').props.session, 'dsh-session')
  assert.deepEqual(forms, [])
  undo()
  assert.equal(workspace.component, component)
})

test('独占时隐藏所有模式入口，退出独占保留共存的 Codex 页面', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, forms, navigations, workspace, registration, copy, undo } = fixture(t)
  const writes = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    writes.push(JSON.parse(init.body))
    return Response.json({ ...coexist, mode: 'codex' })
  })
  installWebMode(ctx, { ...coexist, mode: 'codex', exclusive: true })
  assert.equal(elements(workspace.component({ wide: true })).some(node => node?.type === 'switch'), false)
  const { options, render } = registration.get('plugins.bundle.config')
  assert.equal(options.key, pkg.name)
  const view = elements(render({ ...options.inject(), t: key => copy()[key] }))
  const settings = view.filter(node => node?.type === 'switch')
  assert.deepEqual(settings.map(setting => setting.props.checked), [true, true])
  assert.equal(settings[0].props.disabled, true)
  assert.equal(view.some(node => node?.type === 'button'), false)
  const brand = registration.get('sidebar.brand.name')
  const badge = elements(brand.render(brand.options.inject())).find(node => node?.props?.['data-codex-mode-badge'] === '')
  await badge.props.onClick({ stopPropagation() {} })
  assert.deepEqual(writes, [])
  await settings[1].props.onChange(false)
  assert.deepEqual(writes, [{ exclusive: false, keepPage: true }])
  assert.deepEqual(navigations, [])
  assert.deepEqual(forms, [])
  undo()
})

test('在 DSH 页面打开独占时直接保存偏好，成功后进入 Codex', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, forms, navigations, registration, copy, undo } = fixture(t)
  const writes = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    writes.push(JSON.parse(init.body))
    return Response.json({ ...coexist, exclusive: true, mode: 'codex' })
  })
  installWebMode(ctx, coexist)
  const { options, render } = registration.get('plugins.bundle.config')
  const settings = elements(render({ ...options.inject(), t: key => copy()[key] })).filter(node => node?.type === 'switch')
  await settings[1].props.onChange(true)
  assert.deepEqual(writes, [{ exclusive: true }])
  assert.deepEqual(navigations, ['https://dsh.test/profile/?mode=codex'])
  assert.deepEqual(forms, [])
  undo()
})

test('其他 DSH 页面发现独占后隐藏开关并提示重新加载', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, workspace, registration, copy, undo } = fixture(t)
  let refresh
  t.mock.method(window, 'addEventListener', (event, listener) => {
    if (event === 'focus') refresh = listener
  })
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).searchParams.get('mode'), 'dsh')
    return Response.json({ ...coexist, exclusive: true, mode: 'codex' })
  })
  installWebMode(ctx, coexist)
  await refresh()
  assert.equal(elements(workspace.component({ wide: true })).some(node => node?.type === 'switch'), false)
  const { options, render } = registration.get('shell.overlay')
  const modal = elements(render({ ...options.inject(), t: key => copy()[key] })).find(node => node?.type === 'modal')
  assert.equal(modal.props.description, '实例模式已改变，请重新加载当前页面。')
  undo()
})

test('读取模式设置后仍提示重新加载已更新的 Codex 插件', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, registration, copy, undo } = fixture(t)
  const initial = { ...coexist, mode: 'codex', reloadRequired: true }
  let refresh
  t.mock.method(window, 'addEventListener', (event, listener) => {
    if (event === 'focus') refresh = listener
  })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...coexist, mode: 'codex' }))
  installWebMode(ctx, initial)
  await refresh()
  const { options, render } = registration.get('shell.overlay')
  const modal = elements(render({ ...options.inject(), t: key => copy()[key] })).find(node => node?.type === 'modal')
  assert.equal(modal.props.description, 'DSH Codex 插件已变更，请重新加载当前页面。')
  undo()
})

test('徽标锚定同一个模式菜单，避免向上触发新建会话', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, navigations, registration, workspace } = fixture(t)
  const writes = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (!init.method) return Response.json(coexist)
    writes.push(JSON.parse(init.body))
    return Response.json({ ...coexist, defaultMode: 'codex' })
  })
  installWebMode(ctx, coexist)
  const { options, render } = registration.get('sidebar.brand.name')
  const nodes = elements(render(options.inject()))
  const badge = nodes.find(node => node?.props?.['data-codex-mode-badge'] === '')
  const panel = () => elements(workspace.component({ wide: true }))
  const target = {}
  let stopped = false
  badge.props.onClick({ currentTarget: target, stopPropagation() { stopped = true } })
  assert.equal(stopped, true)
  assert.equal(modeMenu(panel).props.open, true)
  assert.equal(modeMenu(panel).props.anchorRef.current, target)
  assert.deepEqual(writes, [])
  await modeMenu(panel).props.onSelect('codex')
  assert.deepEqual(writes, [{ defaultMode: 'codex', keepPage: true }])
  assert.deepEqual(navigations, ['https://dsh.test/profile/?mode=codex'])
})

test('原生会话仍在提交时不导航到整实例切换页', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, forms, workspace, undo } = fixture(t)
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId: { thread: {} } }) }, binding: () => ({ ctx: {}, session: {} }) },
    conversation: { input: { for: () => ({ state: { getSnapshot: () => ({ phase: 'sending' }) } }) } },
  }
  ctx.get = name => services[name]
  installWebMode(ctx, { ...coexist, coexist: false })
  const panel = () => elements(workspace.component({ wide: true }))
  await modeMenu(panel).props.onSelect('codex')
  assert.deepEqual(forms, [])
  assert.equal(panel().find(node => node?.props?.role === 'status').props.children[0], '请等待当前的提交完成。')
  undo()
})

test('Host 拒绝整实例切换时保留当前页面和原模式', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, forms, navigations, workspace, undo } = fixture(t)
  const current = { ...coexist, coexist: false }
  const writes = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(document.body.inert, true)
    writes.push(JSON.parse(init.body))
    return Response.json({ ...current, error: '正在切换 Web 模式。' }, { status: 409 })
  })
  installWebMode(ctx, current)
  const panel = () => elements(workspace.component({ wide: true }))
  await modeMenu(panel).props.onSelect('codex')
  assert.deepEqual(writes, [{ defaultMode: 'codex' }])
  assert.deepEqual(navigations, [])
  assert.deepEqual(forms, [])
  assert.equal(Boolean(document.body.inert), false)
  assert.equal(modeMenu(panel).props.selectedId, 'dsh')
  assert.equal(panel().find(node => node?.props?.role === 'status').props.children[0], '正在切换 Web 模式。')
  undo()
})

test('极简版折叠菜单保留当前模式入口，切换时只导航不写入偏好', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, navigations, registration, workspace } = fixture(t)
  const current = { ...coexist, mode: 'aggregate', standalone: true, acpAgents }
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.method, undefined)
    return Response.json(current)
  })
  installWebMode(ctx, current)
  const panel = () => elements(workspace.component({ wide: false }))
  assert.equal(registration.has('plugins.bundle.config'), false)
  assert.equal(modeMenu(panel).props.selectedId, 'aggregate')
  assert.deepEqual(modeMenu(panel).props.items.map(({ id }) => id), ['aggregate', 'codex', 'acp:work-grok', 'acp:personal'])
  const trigger = {}
  modeTrigger(panel).props.onClick({ currentTarget: trigger })
  assert.equal(modeMenu(panel).props.anchorRef.current, trigger)
  await modeMenu(panel).props.onSelect('codex')
  assert.deepEqual(navigations, ['https://dsh.test/profile/?mode=codex'])
  assert.equal(fetch.mock.callCount(), 1)
})

test('重新打开菜单读取当前启用来源，并更新 Agent 名称', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, workspace } = fixture(t)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    ++requests
    assert.equal(new URL(url).searchParams.get('mode'), 'dsh')
    assert.equal(init.method, undefined)
    return Response.json({ ...coexist, acpAgents: [{ ...acpAgents[0], name: 'Research' }] })
  })
  installWebMode(ctx, { ...coexist, acpAgents })
  const panel = () => elements(workspace.component({ wide: true }))
  modeTrigger(panel).props.onClick({ currentTarget: {} })
  await new Promise(setImmediate)
  assert.equal(requests, 1)
  assert.deepEqual(modeMenu(panel).props.items.slice(3).map(({ id, label }) => [id, label]), [['acp:work-grok', 'Research']])
})

test('折叠侧栏等待目标图标进入后再导航', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, registration, workspace, navigations } = fixture(t)
  window.setTimeout = setTimeout
  window.clearTimeout = clearTimeout
  document.querySelector = selector => selector === '[data-codex-mode-mark]' ? { getClientRects: () => [{}] } : null
  installWebMode(ctx, { ...coexist, standalone: true, mode: 'codex', acpAgents })
  const panel = () => elements(workspace.component({ wide: false }))
  const navigating = modeMenu(panel).props.onSelect('acp:work-grok')
  const mark = registration.get('sidebar.brand.mark')
  const incoming = elements(mark.render({ ...mark.options.inject(), size: 24 }))
    .find(node => node?.props && 'data-codex-mode-incoming' in node.props)
  assert.ok(incoming)
  assert.deepEqual(navigations, [])
  const target = {}
  incoming.props.onAnimationEnd({ target, currentTarget: target, animationName: 'codex-mode-in' })
  await navigating
  assert.equal(new URL(navigations[0]).searchParams.get('mode'), 'acp:work-grok')
})

test('聚合与 ACP 的侧栏标记复用对应品牌图稿，大小由插槽指定', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, registration } = fixture(t)
  const agents = [...acpAgents,
    { id: 'claude', name: 'Claude Code', brand: 'claude' },
    { id: 'native', name: 'OpenCode', brand: 'opencode', connection: 'opencode' },
    { id: 'work', name: 'Work', brand: 'opencode' },
  ]
  for (const [mode, asset, pieces, name] of [
    ['aggregate', 'harness-hub', ['logo', 'badge']],
    ['acp:work-grok', 'grok', ['logo'], 'Agent'],
    ['acp:claude', 'claude', ['logo', 'logo']],
    ['acp:native', 'opencode', ['logo', 'logo']],
    ['acp:work', 'opencode', ['logo'], 'Work'],
  ]) {
    installWebMode(ctx, { ...coexist, mode, acpAgents: agents })
    const mark = registration.get('sidebar.brand.mark')
    const icon = elements(mark.render({ ...mark.options.inject(), size: 19 })).find(node => node?.type === 'img')
    assert.ok(icon, mode)
    assert.match(icon.props.src, new RegExp(`${asset}-icon\\.svg$`))
    assert.equal(icon.props.width, 19)
    assert.equal(icon.props.height, 19)
    const brand = registration.get('sidebar.brand.name')
    const nodes = elements(brand.render(brand.options.inject()))
    const images = nodes.filter(node => node?.type === 'img')
    assert.deepEqual(images.map(image => new URL(image.props.src).pathname.split('/').at(-1)),
      pieces.map(piece => `${asset}-${piece}.svg`))
    const text = nodes.find(node => node?.props && 'data-codex-mode-word-text' in node.props)
    assert.equal(text?.props.children, name)
  }
})

test('减少动态效果时直接进入目标，不开始品牌交接', async t => {
  const { installWebMode } = await loadControls()
  const { ctx, navigations, workspace } = fixture(t)
  window.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)' })
  document.documentElement = { setAttribute() { assert.fail('Unexpected brand animation') } }
  installWebMode(ctx, { ...coexist, mode: 'codex', standalone: true })
  await modeMenu(() => elements(workspace.component({ wide: true }))).props.onSelect('aggregate')
  assert.deepEqual(navigations, ['https://dsh.test/profile/?mode=aggregate'])
})

test('跨页交接保留目标品牌图片和重命名后的字标', t => {
  fixture(t)
  const src = 'data:image/svg+xml,%3Csvg%2F%3E'
  const getBoundingClientRect = () => ({ x: 11, y: 12, width: 24, height: 24 })
  const image = { currentSrc: src, localName: 'img', getBoundingClientRect }
  const mark = { querySelector: selector => selector === 'svg, img' ? image : null, getBoundingClientRect }
  const text = { textContent: 'Research <Agent>', getBoundingClientRect }
  const word = { querySelector: selector => selector === '[data-codex-mode-word-text]' ? text : null, getBoundingClientRect }
  const brand = { querySelector: selector => selector.includes('incoming') ? word : mark,
    getBoundingClientRect }
  document.querySelector = selector => ({ '[data-codex-mode-mark]': mark, '[data-codex-mode-brand]': brand }[selector])
  let saved
  for (const [name, value] of Object.entries({
    sessionStorage: { setItem(_key, item) { saved = JSON.parse(item) } },
    getComputedStyle: () => ({ color: 'black', font: '16px sans-serif', letterSpacing: 'normal' }),
  })) {
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => Reflect.deleteProperty(globalThis, name))
  }
  saveModeHandoff('https://dsh.test/profile/?mode=acp%3Apersonal', {})
  assert.equal(saved.mode, 'acp:personal')
  assert.deepEqual(saved.pieces.map(({ kind, src: source, text: captured }) => [kind, source ?? captured]),
    [['mark', src], ['word', 'Research <Agent>'], ['badge', src]])
})
