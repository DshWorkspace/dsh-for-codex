import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { openAcpSettings } from '../src/host/acp-settings.mjs'
import { acpAgentMetadata } from '../src/host/acp-configuration.mjs'
import { acpAgentPresets } from '../src/shared/acp-presets.js'
import { acpCapabilities } from '../src/host/acp/extensions.mjs'
import { sessionMcpServers } from '../src/host/acp/mcp-servers.mjs'
import { acpSourcesChanged, parseAcpMcpServers } from '../src/client/native-acp/settings-state.js'

const settingsUrl = 'http://localhost/api/acp/settings'
const grok = {
  id: 'grok', name: 'Grok', command: '/opt/agent tools/grok', args: ['agent', 'stdio'],
  env: { GROK_TOKEN: 'legacy-secret', LOG_LEVEL: 'debug' },
}

async function fixture(t, legacyAgents = []) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'acp-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profile = { dir }
  const warnings = []
  const open = (agents = legacyAgents) => openAcpSettings(profile, agents, warning => warnings.push(warning))
  return { profile, warnings, open, settings: await open() }
}

async function get(route) {
  const response = await route.fetch(new Request(settingsUrl))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  return response.json()
}

function post(route, body) {
  return route.fetch(new Request(settingsUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}

test('首次打开使用旧配置中的稳定 ID 和启动参数，网页只收到环境变量名', async t => {
  const { settings, warnings } = await fixture(t, [grok, { ...grok, id: 'codex' }])
  assert.deepEqual(settings.agents, [{ ...grok, enabled: true }])
  assert.equal(warnings.length, 1)
  assert.deepEqual(await get(settings.route), {
    revision: 0,
    agents: [{
      id: grok.id, name: grok.name, command: grok.command, args: grok.args,
      envKeys: ['GROK_TOKEN', 'LOG_LEVEL'], enabled: true,
    }],
  })
})

test('首次保存迁移旧 Agent，新 Agent 保持 Host 分配的 ID 和配置', async t => {
  const { settings, open } = await fixture(t, [grok])
  const { revision } = await get(settings.route)
  const response = await post(settings.route, {
    revision, action: 'add', id: 'chosen-in-browser', name: 'Example', command: 'example',
    env: { EXAMPLE_TOKEN: 'new-secret' }, enabled: false,
  })
  assert.equal(response.status, 200)
  const added = await response.json()
  assert.equal(added.revision, revision + 1)
  const [migrated, created] = added.agents
  assert.equal(migrated.id, grok.id)
  assert.match(created.id, /^[a-z\d_-]+$/i)
  assert.notEqual(created.id, 'chosen-in-browser')
  assert.deepEqual(created, {
    id: created.id, name: 'Example', command: 'example', args: [], envKeys: ['EXAMPLE_TOKEN'], enabled: false,
  })

  const restarted = await open([{ ...grok, name: 'Changed in startup options' }])
  assert.deepEqual(await get(restarted.route), added)
  assert.deepEqual(restarted.agents, [{ ...grok, enabled: true }, {
    id: created.id, name: 'Example', command: 'example', args: [], env: { EXAMPLE_TOKEN: 'new-secret' }, enabled: false,
  }])
})

test('删除最后一个 Agent 后保存空列表，重启时不恢复旧来源', async t => {
  const { settings, open } = await fixture(t, [grok])
  const { revision } = await get(settings.route)
  const response = await post(settings.route, { revision, action: 'remove', id: grok.id })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { revision: revision + 1, agents: [] })
  const restarted = await open()
  assert.deepEqual(restarted.agents, [])
  assert.deepEqual(await get(restarted.route), { revision: revision + 1, agents: [] })
})

test('并行编辑相同版本时只保存其中一条，冲突回执包含当前的公开设置', async t => {
  const { settings, open } = await fixture(t, [grok])
  const { revision } = await get(settings.route)
  const edit = { revision, action: 'update', id: grok.id }
  const responses = await Promise.all([
    post(settings.route, { ...edit, name: 'Edited' }),
    post(settings.route, { ...edit, enabled: false }),
  ])
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  const saved = await responses.find(response => response.status === 200).json()
  const { error, ...conflict } = await responses.find(response => response.status === 409).json()
  assert.equal(typeof error, 'string')
  assert.deepEqual(conflict, saved)
  assert.deepEqual(saved.agents[0].envKeys, ['GROK_TOKEN', 'LOG_LEVEL'])
  assert.equal(saved.agents[0].env, undefined)
  assert.deepEqual(await get((await open()).route), saved)
})

test('更新环境变量时保留未修改的值，并通知 Host 更新完整配置', async t => {
  const { settings, open } = await fixture(t, [grok])
  const { route, subscribe } = settings
  const updates = []
  const unsubscribe = subscribe(agents => updates.push(agents))
  const { revision } = await get(route)
  const response = await post(route, {
    revision, action: 'update', id: grok.id, enabled: false,
    env: { LOG_LEVEL: null, TRACE_TOKEN: 'new-secret', OPTIONAL_OVERRIDE: '' },
  })
  assert.equal(response.status, 200)
  const snapshot = await response.json()
  assert.deepEqual(snapshot.agents, [{
    id: grok.id, name: grok.name, command: grok.command, args: grok.args,
    envKeys: ['GROK_TOKEN', 'TRACE_TOKEN', 'OPTIONAL_OVERRIDE'], enabled: false,
  }])
  const changed = {
    ...grok, enabled: false, env: { GROK_TOKEN: 'legacy-secret', TRACE_TOKEN: 'new-secret', OPTIONAL_OVERRIDE: '' },
  }
  assert.deepEqual(updates, [[changed]])
  assert.deepEqual(settings.agents, [changed])
  assert.deepEqual((await open()).agents, [changed])

  unsubscribe()
  assert.equal((await post(route, { revision: snapshot.revision, action: 'remove', id: grok.id })).status, 200)
  assert.deepEqual(updates, [[changed]])
})

test('拒绝无效的 ACP 启动配置并保留当前版本', async t => {
  const { settings } = await fixture(t, [grok])
  const before = await get(settings.route)
  for (const patch of [{ command: ' ' }, { args: [1] }, { env: { TOKEN: 5 } }, { env: null }, { enabled: 'false' }]) {
    const response = await post(settings.route, { revision: before.revision, action: 'update', id: grok.id, ...patch })
    assert.equal(response.status, 400)
  }
  assert.deepEqual(await get(settings.route), before)
})

test('保存失败时保留原版本，恢复写入可用后按原版本重试', async t => {
  const { profile, settings, open } = await fixture(t, [grok])
  const unavailable = join(profile.dir, 'dsh-codex')
  await writeFile(unavailable, '目录暂不可用')
  const original = await get(settings.route)
  const edit = { revision: original.revision, action: 'update', id: grok.id, name: 'Renamed' }
  const updates = []
  settings.subscribe(agents => updates.push(agents))
  const failed = await post(settings.route, edit)
  assert.equal(failed.status, 500)
  assert.deepEqual(await get(settings.route), original)
  assert.deepEqual(updates, [])

  await rm(unavailable)
  const response = await post(settings.route, edit)
  assert.equal(response.status, 200)
  assert.deepEqual(updates, [[{ ...grok, name: 'Renamed', enabled: true }]])
  assert.deepEqual(await get((await open()).route), await response.json())
})

test('已保存的文件损坏时不重新启用旧配置，也不显示文件内容', async t => {
  const { profile, open } = await fixture(t, [grok])
  const path = join(profile.dir, 'dsh-codex')
  await mkdir(path)
  await writeFile(join(path, 'acp-settings.json'), 'legacy-secret')
  await assert.rejects(open(), { message: 'ACP Agent 设置文件格式无效。' })
})

test('ACP 设置仅返回 MCP 名称，配置随来源持久化，覆盖和清空不会泄露凭据', async t => {
  const { settings, open, warnings } = await fixture(t)
  assert.equal(parseAcpMcpServers('   '), null)
  assert.equal(parseAcpMcpServers('not json'), undefined)
  const mcpServers = parseAcpMcpServers(JSON.stringify([
    { name: 'local', command: '/opt/private-tool', args: ['private-arg'], env: [{ name: 'SECRET', value: 'private-token' }] },
    { name: 'remote', type: 'http', url: 'https://example.org/private', headers: [{ name: 'Authorization', value: 'private-key' }] },
  ]))
  const add = await post(settings.route, { action: 'add', name: 'Office', command: 'agent', revision: 0, mcpServers })
  assert.equal(add.status, 200)
  const view = await add.json()
  const [agent] = view.agents
  assert.deepEqual(agent.mcpServerNames, ['local', 'remote'])
  assert.doesNotMatch(JSON.stringify(view), /private/)
  const patch = { action: 'update', id: agent.id, revision: 1 }
  const conflict = await post(settings.route, { ...patch, revision: 0 })
  assert.equal(conflict.status, 409)
  assert.doesNotMatch(await conflict.text(), /private/)
  const renamed = await post(settings.route, { ...patch, name: 'Renamed' })
  assert.equal(renamed.status, 200)
  const restarted = await open()
  assert.deepEqual(restarted.agents[0].mcpServers, mcpServers)
  assert.deepEqual(acpAgentMetadata(restarted.agents), [{ id: agent.id, name: 'Renamed' }])
  assert.doesNotMatch(JSON.stringify(await get(restarted.route)), /private/)
  for (const invalid of [[...mcpServers, mcpServers[0]], [{ name: 'invalid', type: 'http', url: 'private' }],
    [{ name: 'invalid', command: 'run', args: [null] }], [{ name: 'invalid', type: 'acp', serverId: 'x' }]]) {
    const rejected = await post(restarted.route, { ...patch, revision: 2, mcpServers: invalid })
    assert.equal(rejected.status, 400)
    assert.doesNotMatch(await rejected.text(), /private/)
  }
  const replace = await post(restarted.route, { ...patch, revision: 2, mcpServers: [{ name: 'new', command: 'run' }] })
  assert.deepEqual((await replace.json()).agents[0].mcpServerNames, ['new'])
  assert.deepEqual(restarted.agents[0].mcpServers, [{ name: 'new', command: 'run', args: [], env: [] }])
  const clear = await post(restarted.route, { ...patch, revision: 3, mcpServers: parseAcpMcpServers('[]') })
  assert.equal((await clear.json()).agents[0].mcpServerNames, undefined)
  assert.deepEqual(sessionMcpServers((await open()).agents[0], {}), [])
  assert.deepEqual(warnings, [])
})

test('客户提供的 MCP 服务按 ACP v1 和 v2 握手选择传输，保留原有服务配置', async t => {
  const stdio = { name: 'local', type: 'stdio', command: '/bin/tool', args: ['a b'], env: [{ name: 'A', value: 'd' }] }
  const http = { name: 'web', type: 'http', url: 'https://example.org/http', headers: [{ name: 'K', value: 'secret' }] }
  const sse = { name: 'events', type: 'sse', url: 'https://example.org/sse', headers: [] }
  const { settings } = await fixture(t, [{ ...grok, mcpServers: [stdio, http, sse] }])
  const [startup] = settings.agents
  const v1 = mcpCapabilities => sessionMcpServers(startup, acpCapabilities({ protocolVersion: 1, agentCapabilities: { mcpCapabilities } }))
  const v2 = mcp => sessionMcpServers(startup, acpCapabilities({ protocolVersion: 2, capabilities: { session: { mcp } } }))
  const local = { ...stdio }
  delete local.type
  assert.deepEqual(v1(), [local])
  assert.deepEqual(v1({ http: true, sse: true }), [local, http, sse])
  assert.deepEqual(v1({ sse: true, http: false }), [local, sse])
  assert.deepEqual(v2(), [])
  assert.deepEqual(v2({ http: {} }), [http])
  assert.deepEqual(v2({ http: {}, stdio: {}, sse: {} }), [stdio, http])
  assert.deepEqual(startup.mcpServers, [stdio, http, sse])
})

test('重载时并存的两个插件只能提交一次相同磁盘版本', async t => {
  const { settings, open } = await fixture(t, [grok])
  const other = await open()
  const edit = { action: 'update', id: grok.id, revision: 0 }
  const responses = await Promise.all([post(settings.route, { ...edit, name: 'First' }), post(other.route, { ...edit, name: 'Second' })])
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  const saved = await get((await open()).route)
  const { error, ...conflict } = await responses.find(response => response.status === 409).json()
  assert.deepEqual(conflict, saved)
})

test('切换 Grok 连接方式保留来源、原 ACP 参数和环境，缺省配置仍走 ACP', async t => {
  const { settings, open } = await fixture(t, [grok])
  assert.equal(settings.agents[0].connection, undefined)
  const patch = { action: 'update', id: grok.id, revision: 0 }
  assert.equal((await post(settings.route, { ...patch, connection: 'other' })).status, 400)
  const changed = await post(settings.route, { ...patch, connection: 'agent-host' })
  const view = await changed.json()
  assert.equal(view.agents[0].connection, 'agent-host')
  assert.equal(JSON.stringify(view).includes('legacy-secret'), false)
  const restarted = await open()
  assert.deepEqual(restarted.agents[0], { ...grok, enabled: true, connection: 'agent-host' })
  assert.equal((await post(restarted.route, { ...patch, revision: view.revision, connection: 'acp' })).status, 200)
  assert.deepEqual((await open()).agents[0], { ...grok, enabled: true, connection: 'acp' })
})

test('OpenCode 预设默认原生连接，已配置的同名命令保留 ACP，显式切换时保留来源和私有配置', async t => {
  const preset = acpAgentPresets.find(item => item.id === 'opencode')
  assert.equal(preset.command, 'opencode')
  assert.deepEqual(preset.args, ['acp'])
  const legacy = { id: 'work', name: 'Work', command: '/opt/agent tools/opencode', args: ['acp', '--print-logs'],
    env: { OPENCODE_CONFIG: 'config-path' }, mcpServers: [{ name: 'legacy', command: 'tool', args: [], env: [] }] }
  const { settings, open } = await fixture(t, [legacy])
  const added = await (await post(settings.route, { revision: 0, action: 'add', ...preset })).json()
  const id = added.agents[1].id
  const sources = acpAgentMetadata(settings.agents)
  assert.deepEqual(sources, [
    { id: 'work', name: 'Work', brand: 'opencode' },
    { id, name: 'OpenCode', brand: 'opencode', connection: 'opencode' },
  ])
  assert.equal(acpSourcesChanged(sources, added.agents), false)
  const patch = { action: 'update', id: 'work' }
  const changed = await (await post(settings.route, { ...patch, revision: added.revision, connection: 'opencode' })).json()
  assert.equal(acpSourcesChanged(sources, changed.agents), true)
  assert.deepEqual(changed.agents[0].envKeys, ['OPENCODE_CONFIG'])
  assert.deepEqual(changed.agents[0].mcpServerNames, ['legacy'])
  const native = acpAgentMetadata(settings.agents)
  assert.equal(native[0].connection, 'opencode')
  assert.equal(acpSourcesChanged(native, changed.agents), false)
  const restored = await open()
  const result = await (await post(restored.route, { ...patch, revision: changed.revision, connection: 'acp' })).json()
  assert.equal(acpSourcesChanged(native, result.agents), true)
  assert.equal(acpSourcesChanged(sources, result.agents), false)
  assert.deepEqual((await open()).agents[0], { ...legacy, enabled: true, connection: 'acp' })
})
