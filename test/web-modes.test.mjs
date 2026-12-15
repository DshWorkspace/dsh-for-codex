import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { build } from 'esbuild'
import { webModeFor } from '../src/shared/web-mode.js'

test('Agent 模式按稳定 ID 解算，停用后回到当前入口的可用默认值', () => {
  const acpAgents = [{ id: 'a', name: 'Same' }, { id: 'b', name: 'Same' }]
  const ordinary = { coexist: true, defaultMode: 'acp:a', acpAgents }
  assert.equal(webModeFor(ordinary, 'acp:b'), 'acp:b')
  assert.equal(webModeFor({ ...ordinary, coexist: false }, 'aggregate'), 'acp:a')
  assert.equal(webModeFor({ ...ordinary, exclusive: true }, 'acp:b'), 'codex')
  assert.equal(webModeFor({ ...ordinary, acpAgents: acpAgents.slice(1) }, 'acp:a'), 'dsh')
  assert.equal(webModeFor({ standalone: true, coexist: true, acpAgents }, 'dsh'), 'aggregate')
  assert.equal(webModeFor({ standalone: true, coexist: true, acpAgents: [] }, 'aggregate'), 'aggregate')
  assert.equal(webModeFor({ standalone: true, coexist: true, acpAgents: [] }, 'acp:a'), 'codex')
})

test('共存设置保存已启用 Agent，停用后同一 Host 状态返回可用默认值', async () => {
  const { createWebModeRoute } = await import('../src/host/web-mode.mjs')
  let preferences = { coexist: true, exclusive: false, defaultMode: 'dsh' }
  let acpAgents = [{ id: 'grok', name: 'Grok', brand: 'grok' }]
  const route = createWebModeRoute({
    get preferences() { return preferences },
    async save(value) { preferences = value },
  }, () => ({ acpAgents }))
  const url = 'http://localhost/api/codex/web-mode?mode=acp%3Agrok'
  const select = mode => route.fetch(new Request(url, { method: 'POST', body: JSON.stringify({ defaultMode: mode }) }))
  assert.equal((await select('acp:other')).status, 400)
  assert.equal((await select('acp:grok')).status, 200)
  assert.equal(preferences.defaultMode, 'acp:grok')
  assert.deepEqual((await (await route.fetch(new Request(url))).json()).acpAgents, acpAgents)
  acpAgents = []
  const disabled = await (await route.fetch(new Request(url))).json()
  assert.equal(disabled.mode, 'dsh')
  assert.equal(disabled.defaultMode, 'dsh')
})

const forgePanel = '@deepseek-ai/dsh-experimental-client-ui-forge'
const adapterId = 'dsh-for-codex'
const sessionController = '@deepseek-ai/dsh-api-session-controller'
const workspaceController = '@deepseek-ai/dsh-api-workspace-controller'

class Storage {
  records = new Map()
  get length() { return this.records.size }
  setItem(key, value) { this.records.set(key, value) }
  getItem(key) { return this.records.get(key) ?? null }
  removeItem(key) { this.records.delete(key) }
  key(index) { return [...this.records.keys()][index] ?? null }
}

test('首次聚合继承原有工作区偏好，后续写入与原有页面隔离', async () => {
  const { installAggregateWorkspaceStorage } = await import('../src/shared/dual-web-entry.js')
  const key = 'dsh.workspace.view.v5'
  const native = new Storage()
  class AggregateStorage extends Storage {}
  const aggregate = new AggregateStorage()
  aggregate.records = native.records
  native.setItem(key, '{"orderBy":"manual"}')
  installAggregateWorkspaceStorage(aggregate, AggregateStorage.prototype)
  assert.equal(aggregate.getItem(key), native.getItem(key))
  aggregate.setItem(key, '{"orderBy":"updated"}')
  assert.equal(native.getItem(key), '{"orderBy":"manual"}')
  class ReopenedStorage extends Storage {}
  const reopened = new ReopenedStorage()
  reopened.records = native.records
  installAggregateWorkspaceStorage(reopened, ReopenedStorage.prototype)
  assert.equal(reopened.getItem(key), '{"orderBy":"updated"}')
})

test('共存页各自搜集待关闭终端，保留原来的终端 shell 偏好', async () => {
  const { installCodexStorageScope } = await import('../src/shared/dual-web-entry.js')
  class ModeStorage extends Storage {}
  const local = new ModeStorage()
  const session = new ModeStorage()
  const prefix = 'dsh.terminal.close.v1.'
  local.setItem(prefix + 'native', 'pending native')
  local.setItem('dsh.terminal.shell', '/bin/zsh')
  session.setItem(prefix + 'session', 'unrelated storage')
  installCodexStorageScope(local, ModeStorage.prototype)
  local.setItem(prefix + 'codex', 'pending codex')
  assert.equal(local.key(0), null)
  assert.equal(local.key(1), 'dsh.terminal.shell')
  assert.equal(local.key(2), prefix + 'codex')
  assert.equal(local.getItem(prefix + 'native'), null)
  assert.equal(local.getItem(prefix + 'codex'), 'pending codex')
  assert.equal(local.getItem('dsh.terminal.shell'), '/bin/zsh')
  local.removeItem(prefix + 'codex')
  assert.equal(local.records.get(prefix + 'native'), 'pending native')
  assert.equal(session.key(0), prefix + 'session')
})

test('混排 Codex 的终端关闭记录只有混排页可恢复', async () => {
  const { installCodexStorageScope } = await import('../src/shared/dual-web-entry.js')
  class AggregateStorage extends Storage {}
  class CodexStorage extends Storage {}
  const native = new Storage()
  const aggregate = new AggregateStorage()
  const codex = new CodexStorage()
  aggregate.records = codex.records = native.records
  const resume = installCodexStorageScope(aggregate, AggregateStorage.prototype, 'aggregate')
  installCodexStorageScope(codex, CodexStorage.prototype)
  const prefix = 'dsh.terminal.close.v1.'
  native.setItem(prefix + 'dsh', JSON.stringify({ sessionId: 'same-id' }))
  codex.setItem(prefix + 'codex', JSON.stringify({ sessionId: 'same-id' }))
  aggregate.setItem(prefix + 'mixed', JSON.stringify({ sessionId: 'codex:same-id' }))
  const pending = store => [...Array(3)].map((_, index) => store.key(index)).filter(key => key?.startsWith(prefix))
  assert.deepEqual(pending(native), [prefix + 'dsh'])
  assert.deepEqual(pending(codex), [prefix + 'codex'])
  assert.deepEqual(pending(aggregate), [])
  assert.deepEqual(resume(), ['mixed'])
  assert.deepEqual(resume(), [])
  assert.deepEqual(pending(aggregate), [prefix + 'mixed'])
  assert.equal(JSON.parse(aggregate.getItem(prefix + 'mixed')).sessionId, 'codex:same-id')
})

async function makeProfile(t, manifest) {
  const runtime = fileURLToPath(new URL('../.runtime/', import.meta.url))
  await mkdir(runtime, { recursive: true })
  const dir = await mkdtemp(join(runtime, 'web-mode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'package.json'), manifest)
  return { dir }
}

test('独占只保存入口偏好，重开后仍覆盖显式 DSH 入口', async t => {
  const { createWebModeRoute, openWebModes } = await import('../src/host/web-mode.mjs')
  const manifest = JSON.stringify({ dsh: { profile: { bundles: ['dsh-for-codex'] } } })
  const profile = await makeProfile(t, manifest)
  const path = 'http://localhost/api/codex/web-mode?mode=dsh'
  const open = async () => createWebModeRoute(await openWebModes(profile))
  let route = await open()
  const set = patch => route.fetch(new Request(path, { method: 'POST', body: JSON.stringify(patch) }))
  const status = async () => (await route.fetch(new Request(path))).json()

  const enabled = await set({ exclusive: true })
  const result = await enabled.json()
  assert.equal(enabled.status, 200, result.error)
  assert.equal(result.mode, 'codex')
  route = await open()
  assert.equal((await status()).mode, 'codex')
  assert.equal((await set({ defaultMode: 'dsh' })).status, 409)
  assert.equal((await set({ exclusive: false })).status, 200)
  assert.deepEqual(await status(), { coexist: true, exclusive: false, defaultMode: 'dsh', mode: 'dsh', available: true })
  assert.equal(await readFile(join(profile.dir, 'package.json'), 'utf8'), manifest)
})

test('共存模式下地址优先，新开的空白入口使用 profile 默认值', () => {
  const preferences = { coexist: true, exclusive: false, defaultMode: 'codex' }
  assert.equal(webModeFor(preferences, 'dsh'), 'dsh')
  assert.equal(webModeFor(preferences, 'codex'), 'codex')
  assert.equal(webModeFor(preferences, null), 'codex')
})

test('单模式和独占模式覆盖显式 URL，独占优先于保存的默认模式', () => {
  const dshOnly = { coexist: false, exclusive: false, defaultMode: 'dsh' }
  assert.equal(webModeFor(dshOnly, 'codex'), 'dsh')
  assert.equal(webModeFor({ ...dshOnly, exclusive: true }, 'dsh'), 'codex')
})

test('混排地址在共存时单独选择，也可持久设为实例默认模式', async t => {
  const { createWebModeRoute, openWebModes } = await import('../src/host/web-mode.mjs')
  const profile = await makeProfile(t, '{}')
  const route = createWebModeRoute(await openWebModes(profile))
  const base = 'http://localhost/api/codex/web-mode'
  const entry = `${base}?mode=aggregate`
  const request = async (path = entry, patch) => route.fetch(new Request(path, patch && {
    method: 'POST', body: JSON.stringify(patch),
  }))
  const readMode = async (path, patch) => (await (await request(path, patch)).json()).mode

  assert.equal(await readMode(), 'aggregate')
  assert.equal(await readMode(base), 'dsh')
  assert.equal((await request(entry, { defaultMode: 'aggregate' })).status, 200)
  assert.equal(await readMode(base), 'aggregate')
  assert.equal(await readMode(entry, { defaultMode: 'codex' }), 'aggregate')
  assert.equal(await readMode(base), 'codex')
  assert.equal(await readMode(entry, { coexist: false }), 'codex')
  assert.equal(await readMode(entry, { coexist: true }), 'aggregate')
  assert.equal(await readMode(entry, { exclusive: true }), 'codex')
  assert.equal(await readMode(entry, { exclusive: false }), 'aggregate')
})

test('混排入口使用原生启动图，隔离官方服务并从实际 Cordis Loader 取回控制器', async t => {
  const { installDualWebEntry } = await import('../src/host/dual-web-entry.mjs')
  const others = 'other-plugin'
  const graph = {
    rev: 'initial', release: { version: '0.2.3' },
    entries: [sessionController, workspaceController, adapterId, others].map(id => ({ id, rev: 'before', url: `./${id}.js` })),
    batches: [{ phase: 'bootstrap', url: './bundle.js', rev: 'initial', entries: [sessionController, workspaceController, adapterId, others] }],
  }
  const scripts = []
  installDualWebEntry({ get: () => ({ dir: '/private/profile' }), inject(_, apply) {
    apply({ webServer: {}, clientModules: { graphFor: () => graph }, on(name, inject) {
      assert.equal(name, 'webserver/index-inject')
      inject(scripts, { principal: { kind: 'owner' } })
    } })
  } }, { preferences: { coexist: true, exclusive: false, defaultMode: 'dsh' } })

  class PageStorage extends Storage {}
  const localStorage = new PageStorage()
  localStorage.setItem('dsh.sessions.current', 'native selection')
  localStorage.setItem('dsh.conversation.dsh-session', 'native draft')
  localStorage.setItem('dsh.codex.conversation.codex-session', 'codex draft')
  const events = []
  let entries
  const page = createContext({
    URL, location: { href: 'http://localhost/?mode=aggregate' },
    history: { replaceState: (_, __, next) => assert.fail(`不应改写混排地址 ${next}`) },
    window: { localStorage, addEventListener() {}, dispatchEvent(event) { events.push(event.type) } },
    Storage: PageStorage, sessionStorage: new PageStorage(), Event,
    __DSH_BOOT__: graph, __ModuleLoader__: { create: () => ({ entries }) },
  })
  for (const script of scripts.filter(entry => entry.kind === 'script')) runInContext(script.text, page)
  assert.equal(page.__DSH_CODEX_WEB_MODE__.mode, 'aggregate')
  assert.match(page.__DSH_CODEX_WEB_MODE__.workspaceCache, /^[a-f0-9]{64}$/)
  assert.equal(page.__DSH_BOOT__, graph)
  assert.equal(localStorage.getItem('dsh.sessions.current'), null)
  localStorage.setItem('dsh.sessions.current', 'aggregate selection')
  assert.equal(localStorage.records.get('dsh.aggregate.sessions.current'), 'aggregate selection')
  assert.equal(localStorage.records.get('dsh.sessions.current'), 'native selection')
  assert.equal(localStorage.getItem('dsh.conversation.dsh-session'), 'native draft')
  assert.equal(localStorage.getItem('dsh.codex.conversation.codex-session'), 'codex draft')

  const { outputFiles } = await build({
    stdin: {
      contents: `export { ClientEntries } from './entries.ts'
        export { parseBootManifest } from './manifest.ts'`,
      resolveDir: fileURLToPath(new URL('./', import.meta.resolve('@deepseek-ai/dsh-client-modules/src/client/entries.ts'))),
    },
    bundle: true, format: 'esm', write: false,
  })
  const { ClientEntries, parseBootManifest } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`)
  const manifest = parseBootManifest(graph)
  const routineGraphs = []
  entries = new ClientEntries({ manifest }, {
    update(next) { routineGraphs.push(next) }, prune() {},
  })
  page.__ModuleLoader__.create()
  const previous = globalThis.__DSH_NATIVE_CONTROLLER_SCOPES__
  globalThis.__DSH_NATIVE_CONTROLLER_SCOPES__ = page.__DSH_NATIVE_CONTROLLER_SCOPES__
  t.after(() => { globalThis.__DSH_NATIVE_CONTROLLER_SCOPES__ = previous })
  const { withNativeControllers } = await import('../src/client/native-dsh/native-controllers.js')

  const ctx = new Context()
  await ctx.plugin(Loader)
  t.after(() => ctx.fiber.dispose())
  const loader = ctx.loader
  const owners = []
  const provider = (service, input) => ({ inject: ['nativeProviderReady'], apply(scope) {
    owners.push(service)
    scope.provide(service, { [input]: () => `${service} from official entry` })
  } })
  const instances = {
    [sessionController]: provider('sessions', 'search'),
    [workspaceController]: provider('workspaces', 'create'),
    [adapterId]: { apply(scope) {
      return withNativeControllers(scope, ({ sessions, workspaces }) => {
        scope.provide('sessions', { search: sessions.search })
        scope.provide('workspaces', { create: workspaces.create })
      })
    } },
    [others]: { inject: ['sessions', 'workspaces'], apply(scope) {
      scope.provide('consumer', [scope.sessions.search(), scope.workspaces.create()])
    } },
  }
  loader.internal = { import: async id => instances[id] }
  const ready = entries.start(loader, manifest)
  await page.__DSH_NATIVE_CONTROLLER_SCOPES__
  assert.equal(ctx.get('sessions'), undefined)
  assert.deepEqual(owners, [])
  ctx.provide('nativeProviderReady', true)
  await ready
  assert.deepEqual(ctx.consumer, ['sessions from official entry', 'workspaces from official entry'])
  assert.deepEqual(owners.sort(), ['sessions', 'workspaces'])

  const revised = id => ({ ...graph, entries: graph.entries.map(entry => ({ ...entry, rev: entry.id === id ? 'after' : entry.rev })) })
  await entries.sync(graph)
  assert.equal(routineGraphs.length, 1)
  await entries.sync(revised(sessionController))
  await entries.reload(workspaceController, 'after')
  await entries.reload(adapterId, 'after')
  assert.deepEqual(events, ['dsh-codex:client-reload'])
  assert.equal(page.__DSH_CODEX_WEB_MODE__.reloadRequired, true)
  assert.equal(routineGraphs.length, 1)
  assert.deepEqual(owners.sort(), ['sessions', 'workspaces'])
})

test('极简启动在下一次导航使用当前 ACP 目录并支持显式 Codex 页面', async () => {
  const { installStandaloneAcpEntry } = await import('../src/host/dual-web-entry.mjs')
  let add
  let agents = []
  let draining
  installStandaloneAcpEntry({ get: () => ({ dir: '/private/profile' }), inject(_, apply) {
    apply({ on(name, listener) { assert.equal(name, 'webserver/index-inject'); add = listener } })
  } }, () => ({ acpAgents: agents, ...(draining && { drainingAcpAgents: draining }) }))
  function open(search) {
    const table = []
    add(table)
    const localStorage = new Storage()
    class PageStorage extends Storage {}
    const page = createContext({ location: { href: 'http://localhost/' + search }, URL,
      history: { replaceState: (_, __, url) => { page.location.href = url.href } },
      window: { addEventListener() {}, localStorage }, Storage: PageStorage })
    for (const entry of table.filter(row => row.kind === 'script')) runInContext(entry.text, page)
    return { ...JSON.parse(JSON.stringify(page.__DSH_CODEX_WEB_MODE__)), href: page.location.href }
  }
  assert.equal(open('').mode, 'codex')
  assert.equal(open('').href, 'http://localhost/')
  agents = [{ id: 'grok', name: 'Grok' }]
  assert.deepEqual(open('').acpAgents, agents)
  assert.equal(open('').mode, 'aggregate')
  assert.equal(open('?mode=codex').mode, 'codex')
  assert.equal(open('?mode=acp%3Agrok').mode, 'acp:grok')
  assert.equal(open('?mode=dsh').href, 'http://localhost/?mode=aggregate')
  draining = agents
  agents = []
  assert.deepEqual(open('').drainingAcpAgents, draining)
  assert.equal(open('').mode, 'aggregate')
  assert.equal(open('?mode=acp%3Agrok').mode, 'aggregate')
})

test('独立 ACP 页面将同名会话的选择、草稿和工作区偏好按来源隔离', async () => {
  const { installCodexStorageScope } = await import('../src/shared/dual-web-entry.js')
  class GrokStorage extends Storage {}
  class ClaudeStorage extends Storage {}
  const grok = new GrokStorage()
  const claude = new ClaudeStorage()
  const base = new Storage()
  grok.records = claude.records = base.records
  installCodexStorageScope(grok, GrokStorage.prototype, 'acp:grok')
  installCodexStorageScope(claude, ClaudeStorage.prototype, 'acp:claude')
  for (const key of ['dsh.sessions.current', 'dsh.conversation.existing', 'dsh.workspace.view.v5']) {
    base.setItem(key, 'native')
    grok.setItem(key, 'Grok')
    claude.setItem(key, 'Claude')
    assert.equal(base.getItem(key), 'native')
    assert.equal(grok.getItem(key), 'Grok')
    assert.equal(claude.getItem(key), 'Claude')
  }
})

test('共存默认值、统一入口与独占沿用同一组偏好', async () => {
  const { createWebModeRoute } = await import('../src/host/web-mode.mjs')
  let preferences = { coexist: true, exclusive: false, defaultMode: 'dsh' }
  const route = createWebModeRoute({
    get preferences() { return preferences },
    async save(value) { preferences = value },
  })
  const path = 'http://localhost/api/codex/web-mode?mode=dsh'
  const set = async patch => {
    const response = await route.fetch(new Request(path, { method: 'POST', body: JSON.stringify(patch) }))
    assert.equal(response.status, 200)
    return (await response.json()).mode
  }
  assert.equal(await set({ defaultMode: 'codex' }), 'dsh')
  assert.equal(await set({ coexist: false }), 'codex')
  assert.equal(await set({ defaultMode: 'dsh' }), 'dsh')
  assert.equal(await set({ exclusive: true }), 'codex')
  assert.equal(await set({ exclusive: false }), 'dsh')
  assert.deepEqual(preferences, { coexist: false, exclusive: false, defaultMode: 'dsh' })
})

test('保存失败时保留原设置，并发提交收到冲突', async () => {
  const { createWebModeRoute } = await import('../src/host/web-mode.mjs')
  const preferences = { coexist: true, exclusive: false, defaultMode: 'dsh' }
  const started = Promise.withResolvers()
  const write = Promise.withResolvers()
  const route = createWebModeRoute({
    preferences,
    save() { started.resolve(); return write.promise },
  })
  const path = 'http://localhost/api/codex/web-mode'
  const set = patch => route.fetch(new Request(path, { method: 'POST', body: JSON.stringify(patch) }))
  const first = set({ exclusive: true })
  await started.promise
  assert.equal((await set({ coexist: false })).status, 409)
  const reading = route.fetch(new Request(path))
  write.reject(new Error('无法写入'))
  const response = await first
  assert.equal(response.status, 500)
  assert.equal((await response.json()).mode, 'dsh')
  assert.deepEqual(await (await reading).json(), { ...preferences, mode: 'dsh', available: true })
})

test('旧共存标签页的侧栏开关不能覆盖已经统一的实例入口', async () => {
  const { createWebModeRoute } = await import('../src/host/web-mode.mjs')
  const route = createWebModeRoute({
    preferences: { coexist: false, exclusive: false, defaultMode: 'dsh' },
    async save() { assert.fail('旧标签页不能覆盖实例模式') },
  })
  const response = await route.fetch(new Request('http://localhost/api/codex/web-mode', {
    method: 'POST', body: JSON.stringify({ defaultMode: 'codex', keepPage: true }),
  }))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).mode, 'dsh')
})

test('Codex 启动图跳过原生会话功能并保留共用组件和独立插件', async () => {
  const { selectCodexBoot } = await import('../src/shared/dual-web-entry.js')
  const native = [
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-api-job-controller',
    '@deepseek-ai/dsh-client-ui-jobs',
    '@deepseek-ai/dsh-client-ui-message-feedback',
    '@deepseek-ai/dsh-client-ui-schedule',
    '@deepseek-ai/dsh-client-ui-skill',
    forgePanel,
    '@deepseek-ai/dsh-session-log-export',
  ]
  const shared = '@deepseek-ai/dsh-client-ui-context-menu'
  const hotReload = '@deepseek-ai/dsh-client-hmr'
  const terminal = { id: '@deepseek-ai/dsh-api-terminal-controller' }
  const terminalTab = { id: '@deepseek-ai/dsh-client-ui-sidebar-terminal', inject: [terminal.id] }
  const codex = { id: 'dsh-for-codex', inject: [shared, ...native] }
  const graph = {
    entries: [...native.map(id => ({ id })), { id: shared }, { id: hotReload }, terminal, terminalTab, codex, { id: 'custom-plugin' }],
    batches: [
      { phase: 'bootstrap', entries: native },
      { phase: 'application', entries: [shared, hotReload, terminal.id, terminalTab.id, codex.id, 'custom-plugin'] },
    ],
  }
  assert.deepEqual(selectCodexBoot(graph), {
    entries: [{ id: shared }, { id: hotReload }, terminal, terminalTab, { ...codex, inject: [shared] }, { id: 'custom-plugin' }],
    batches: [{ phase: 'application', entries: [shared, hotReload, terminal.id, terminalTab.id, codex.id, 'custom-plugin'] }],
  })
  assert.deepEqual(graph.entries.find(entry => entry.id === codex.id).inject, [shared, ...native])
})

test('Codex 热更新沿用启动筛选，更新会话控制器前提示重新加载', async () => {
  const { installCodexGraphSync, selectCodexBoot } = await import('../src/shared/dual-web-entry.js')
  const adapter = { id: 'dsh-for-codex', rev: 'boot' }
  const native = '@deepseek-ai/dsh-api-session-controller'
  const feature = { id: 'extra-plugin', inject: [native] }
  const graph = entries => ({ release: { version: '0.2.3' }, entries, batches: [{ entries: entries.map(row => row.id) }] })
  const boot = graph([adapter])
  const applied = []
  const rebuilt = []
  let reloads = 0
  const loader = { create: () => ({
    entries: { async sync(next) { applied.push(next) }, async reload(...args) { rebuilt.push(args) } },
  }) }
  installCodexGraphSync(loader, boot, adapter.id, selectCodexBoot, () => { reloads++ })
  const { entries } = loader.create()
  await entries.sync(graph([{ id: native }, adapter, { id: forgePanel }, feature]))
  await entries.reload(feature.id, 'new')
  await entries.sync(graph([feature]))
  await entries.sync(graph([{ ...adapter, rev: 'new' }, feature]))
  await entries.reload(adapter.id, 'new')
  await entries.sync(boot)
  const otherRelease = { release: { version: '0.2.4' } }
  await entries.sync(otherRelease)
  assert.deepEqual(applied, [graph([adapter, { ...feature, inject: [] }]), boot, otherRelease])
  assert.deepEqual(rebuilt, [[feature.id, 'new']])
  assert.equal(reloads, 1)
})
