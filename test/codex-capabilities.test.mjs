import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativeRpc } from './support/codex-rpc.mjs'
import { createCodexCapabilityRoute } from '../src/host/codex-capability-route.mjs'

test('仅写入的 Codex 能力不开放读取，统一验证请求并传递取消信号', async () => {
  const owner = new AbortController()
  let received
  const route = createCodexCapabilityRoute('post-only', owner.signal, undefined, (body, signal) => {
    received = signal
    return body
  })
  assert.deepEqual(route.methods, ['POST'])
  const post = (body, type = 'application/json') => route.fetch(new Request('http://local' + route.path, {
    method: 'POST', headers: { 'Content-Type': type }, body,
  }))
  assert.equal((await post('{}', 'text/plain')).status, 415)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post('[]')).status, 400)
  assert.equal(received, undefined)
  const response = await post('{"test":1}', 'application/json; charset=utf-8')
  assert.deepEqual(await response.json(), { test: 1 })
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  owner.abort()
  assert.equal(received.aborted, true)
})

function access(routes, path, parameters) {
  const url = new URL(`/api/codex/${path}`, 'http://local')
  const { method = 'GET', ...data } = parameters ?? {}
  const route = routes.find(route => route.path === url.pathname && route.methods.includes(method))
  assert.ok(route, path)
  if (method === 'GET') url.search = new URLSearchParams(data).toString()
  return route.fetch(new Request(url, method === 'GET' ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  }))
}

test('插件目录、App 授权和安装状态读回原生 Codex，区分本地与远程来源', { timeout: 5_000 }, async t => {
  const { createCodexPluginRoutes } = await import('../src/host/codex-plugins.mjs')
  const { pluginRequestSource, pluginUninstallId } = await import('../src/shared/codex-plugin-source.js')
  const cwd = '/test/project'
  const marketplacePath = '/test/project/.agents/plugins/marketplace.json'
  const app = { id: 'fixture-app', name: 'Fixture App', installUrl: 'https://example.invalid/app' }
  const remoteId = 'plugins_mail_remote_fixture'
  let installed = false
  const native = await nativeRpc(t, (method, params) => {
    const plugin = { id: 'notes@lab', name: 'notes', installed, enabled: installed, source: { type: 'local' },
      interface: { displayName: 'Notes', shortDescription: 'Project notes', longDescription: 'Keep project notes.',
        screenshotUrls: ['https://example.invalid/screenshot'] } }
    const local = { name: 'lab', path: marketplacePath, plugins: [plugin] }
    const remote = { id: 'mail@remote', name: 'mail', installed, enabled: installed, source: { type: 'remote' },
      remotePluginId: 'plugins_alternate_backend_id', shareContext: { remotePluginId: remoteId } }
    switch (method) {
      case 'plugin/list':
        assert.deepEqual(params, { cwds: [cwd] })
        return { marketplaces: [local, { name: 'remote', path: null, plugins: [remote] }] }
      case 'plugin/installed':
        assert.deepEqual(params, { cwds: [cwd] })
        return { marketplaces: installed ? [local] : [] }
      case 'plugin/read':
        if (params.remoteMarketplaceName) {
          assert.deepEqual(params, { pluginName: remoteId, remoteMarketplaceName: 'remote' })
          return { plugin: { summary: remote, apps: [] } }
        }
        assert.deepEqual(params, { pluginName: 'notes', marketplacePath })
        return { plugin: { summary: plugin, apps: [app], skills: [{ name: 'write' }], mcpServers: ['notes'] } }
      case 'app/list':
        if (!params.cursor) return { data: [{ id: 'unrelated', name: 'Unrelated' }], nextCursor: 'second' }
        return { data: [{ ...app, isAccessible: installed, isEnabled: true }] }
      case 'plugin/install':
        assert.deepEqual({ ...params, installAttemptId: undefined }, { pluginName: remoteId, remoteMarketplaceName: 'remote', installAttemptId: undefined })
        installed = true
        return { authPolicy: 'ON_INSTALL', appsNeedingAuth: [app] }
      case 'plugin/uninstall':
        assert.deepEqual(params, { pluginId: remoteId })
        installed = false
        return {}
      default: throw new Error(`unexpected ${method}`)
    }
  })
  const routes = createCodexPluginRoutes(native.socketPath, native.signal)
  const request = (path, params) => access(routes, path, params)
  const installedOnly = await (await request('plugins', { cwd, part: 'installed' })).json()
  assert.deepEqual(installedOnly.installed.marketplaces, [])
  assert.deepEqual(native.calls.map(call => call.method), ['plugin/installed'])
  const initial = await (await request('plugins', { cwd })).json()
  assert.deepEqual(initial.installed.marketplaces, [])
  assert.deepEqual(initial.catalog.marketplaces.map(market => market.name), ['lab', 'remote'])
  const [local, remote] = initial.catalog.marketplaces
  assert.equal(local.plugins[0].interface.shortDescription, 'Project notes')
  assert.equal(local.plugins[0].interface.screenshotUrls, undefined)
  const detail = pluginRequestSource(local, local.plugins[0])
  assert.deepEqual(detail, { pluginName: 'notes', marketplacePath })
  const metadata = await (await request('plugin', detail)).json()
  assert.deepEqual(metadata.plugin.apps, [app])
  assert.equal(metadata.plugin.summary.interface.longDescription, 'Keep project notes.')
  assert.equal(native.calls.some(call => call.method === 'app/list'), false)
  const appStates = () => request('plugin-apps', { appIds: JSON.stringify([app.id]) }).then(response => response.json())
  assert.equal((await appStates()).appStates[0].isAccessible, false)
  assert.equal((await request('plugin', { ...detail, remoteMarketplaceName: 'remote' })).status, 400)
  const remoteSource = pluginRequestSource(remote, remote.plugins[0])
  const remoteDetail = await (await request('plugin', remoteSource)).json()
  assert.equal(remoteDetail.plugin.summary.name, 'mail')
  const result = await request('plugins', { method: 'POST', action: 'install', ...remoteSource })
  assert.equal(result.status, 200)
  assert.deepEqual((await result.json()).appsNeedingAuth, [app])
  const refreshed = await (await request('plugins', { cwd })).json()
  assert.equal(refreshed.installed.marketplaces[0].plugins[0].id, 'notes@lab')
  const plugin = await (await request('plugin', detail)).json()
  assert.deepEqual(plugin.plugin.skills, [{ name: 'write' }])
  assert.deepEqual(plugin.plugin.mcpServers, ['notes'])
  assert.deepEqual((await appStates()).appStates, [{ ...app, isAccessible: true, isEnabled: true }])
  assert.equal(pluginUninstallId(plugin.plugin.summary), 'notes@lab')
  assert.equal(pluginUninstallId({ ...remoteDetail.plugin.summary, shareContext: null }), 'plugins_alternate_backend_id')
  assert.equal((await request('plugins', { method: 'POST', action: 'uninstall', pluginId: pluginUninstallId(remoteDetail.plugin.summary) })).status, 200)
  assert.deepEqual((await (await request('plugins', { cwd })).json()).installed.marketplaces, [])
})

test('插件启停更新原生配置并保留安装，沿用 Codex 的插件管理策略', { timeout: 5_000 }, async t => {
  const { createCodexPluginRoutes } = await import('../src/host/codex-plugins.mjs')
  const source = { pluginName: 'plugins_mail_remote_fixture', remoteMarketplaceName: 'remote' }
  const plugin = { id: 'mail.tools@remote', name: 'mail.tools', installed: true, enabled: true, availability: 'AVAILABLE',
    installPolicy: 'AVAILABLE', source: { type: 'remote' }, remotePluginId: source.pluginName }
  let writable = true
  const native = await nativeRpc(t, (method, params) => {
    if (method === 'plugin/read') {
      assert.deepEqual(params, source)
      return { plugin: { summary: plugin, apps: [] } }
    }
    if (method === 'plugin/installed') return { marketplaces: [{ name: 'remote', plugins: [plugin] }] }
    assert.equal(method, 'config/value/write')
    assert.deepEqual(params, { keyPath: 'plugins."mail.tools@remote"', value: { enabled: !plugin.enabled }, mergeStrategy: 'upsert' })
    if (!writable) throw new Error('此配置由管理员管理。')
    plugin.enabled = params.value.enabled
    return { status: 'ok' }
  })
  const routes = createCodexPluginRoutes(native.socketPath, native.signal)
  const change = action => access(routes, 'plugins', { method: 'POST', action, ...source })
  assert.equal((await change('disable')).status, 200)
  const { installed } = await (await access(routes, 'plugins', { part: 'installed' })).json()
  assert.equal(installed.marketplaces[0].plugins[0].installed, true)
  assert.equal(installed.marketplaces[0].plugins[0].enabled, false)
  assert.equal((await change('enable')).status, 200)
  assert.equal((await (await access(routes, 'plugin', source)).json()).plugin.summary.enabled, true)

  writable = false
  const rejected = await change('disable')
  assert.equal(rejected.status, 400)
  assert.equal((await rejected.json()).error, '此配置由管理员管理。')
  plugin.installPolicy = 'INSTALLED_BY_DEFAULT'
  assert.equal((await change('disable')).status, 400)
  plugin.installPolicy = 'AVAILABLE'
  plugin.availability = 'DISABLED_BY_ADMIN'
  assert.equal((await change('disable')).status, 400)
  assert.equal(native.calls.filter(call => call.method === 'config/value/write').length, 3)
})

test('读取原生 MCP 工具分页、刷新配置并关联 OAuth 完成通知', { timeout: 5_000 }, async t => {
  const { createCodexMcpRoutes } = await import('../src/host/codex-mcp.mjs')
  const name = 'notes'
  const threadId = 'fixture-thread'
  let authStatus = 'notLoggedIn'
  let reloaded = false
  const native = await nativeRpc(t, (method, params) => {
    if (method === 'config/mcpServer/reload') {
      assert.equal(params, null)
      reloaded = true
      return {}
    }
    if (method === 'mcpServer/oauth/login') {
      assert.equal(params.name, name)
      assert.equal(params.threadId, threadId)
      return { authorizationUrl: 'https://example.invalid/oauth', loginId: 'native-login' }
    }
    assert.equal(method, 'mcpServerStatus/list')
    assert.equal(params.threadId, threadId)
    assert.equal(params.detail, 'toolsAndAuthOnly')
    const notes = { name, authStatus, runtimeStatus: reloaded ? 'connected' : 'notStarted', tools: { echo: { name: 'echo' } } }
    return params.cursor ? { data: [notes] } : { data: [{ name: 'a', tools: {} }], nextCursor: 'opaque' }
  })
  const routes = createCodexMcpRoutes(native.socketPath, native.signal)
  const request = (path, params) => access(routes, path, params)
  const inventory = await (await request('mcp', { threadId })).json()
  assert.deepEqual(inventory.servers.map(server => server.name), ['a', name])
  assert.equal(inventory.servers[1].tools.echo.name, 'echo')
  const login = await (await request('mcp', { method: 'POST', action: 'login', name, threadId })).json()
  assert.equal(login.authorizationUrl, 'https://example.invalid/oauth')
  assert.ok(login.attemptId)
  const read = async () => (await request('mcp-login', { attemptId: login.attemptId })).json()
  native.notify('mcpServer/oauthLogin/completed', { name, threadId, loginId: 'other', success: true })
  assert.deepEqual(await read(), { state: 'pending' })
  authStatus = 'oAuth'
  native.notify('mcpServer/oauthLogin/completed', { name, threadId, loginId: 'native-login', success: true })
  for (let i = 0; i < 20 && (await read()).state === 'pending'; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(await read(), { state: 'success' })
  assert.equal((await request('mcp', { method: 'POST', action: 'reload' })).status, 200)
  const updated = await (await request('mcp', { threadId })).json()
  assert.equal(updated.servers[1].authStatus, 'oAuth')
  assert.equal(updated.servers[1].runtimeStatus, 'connected')
})

test('网页可清除填过的可选 MCP 文本字段', async () => {
  const { mcpFieldInput } = await import('../src/client/native-dsh/mcp-field-input.js')
  assert.equal(mcpFieldInput({ type: 'string', minLength: 1 }, { value: 'text' }), 'text')
  assert.equal(mcpFieldInput({ type: 'string', minLength: 1 }, { value: '' }), undefined)
  assert.equal(mcpFieldInput({ type: 'string', format: 'email' }, { value: '' }), undefined)
  assert.equal(mcpFieldInput({ type: 'string', minLength: 1, required: true }, { value: '' }), '')
  assert.equal(mcpFieldInput({ type: 'string' }, { value: '' }), '')
})
