import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import protobuf from 'protobufjs'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { acpRequests, fixtureAgent, prompt } from './support/acp-agent.mjs'
import { background, input, notification, sessionId, step } from './support/acp-history.mjs'
import { acpAgentPresets, hubParent } from '../src/shared/acp-presets.js'
import { acpAgentMetadata, readAcpAgents } from '../src/host/acp-configuration.mjs'
import { createAcpRuntime } from '../src/host/acp/routes.mjs'
import { installAntigravityBridge, openAntigravityFrame, parkAntigravityFrame, disposeAntigravityFrame } from '../src/client/native-acp/antigravity-bridge.js'
import { acpSourcesChanged } from '../src/client/native-acp/settings-state.js'

const preset = acpAgentPresets.find(agent => agent.id === 'antigravity')

test('agy 预设本机默认官方聊天，旧配置不迁移，切换后要求重新装配，普通域名不访问 Hub', () => {
  assert.equal(preset.connection, 'web-ui')
  const legacy = { id: 'old', name: 'Home', command: '/local/agy', args: ['acp'], enabled: true }
  const active = acpAgentMetadata(readAcpAgents([legacy], assert.fail))
  assert.equal(active[0].connection, undefined)
  const enabled = { ...legacy, connection: preset.connection }
  assert.equal(acpSourcesChanged(active, [enabled]), true)
  assert.equal(acpSourcesChanged(acpAgentMetadata([enabled]), [enabled]), false)
  assert.deepEqual(readAcpAgents([{ ...enabled, command: 'grok' }], () => {}), [])
  for (const host of ['localhost:3190', '127.0.0.1:3190']) assert.ok(hubParent(new URL('http://' + host)))
  for (const url of ['https://dsh.test', 'http://localhost.example', 'http://192.168.1.2', 'file:///tmp']) {
    assert.equal(hubParent(new URL(url)), false)
  }
})

test('宿主只接受当前 iframe 与回环来源的扩展消息，不能调用编辑器或越权打开文件', t => {
  const previous = globalThis.window
  const events = globalThis.window = new EventTarget()
  t.after(() => { globalThis.window = previous })
  const owner = new AbortController()
  const replies = [], paths = []
  const origin = 'http://localhost:59123'
  const child = { postMessage(data, target) { assert.equal(target, origin); replies.push(data) } }
  const { open } = installAntigravityBridge({ contentWindow: child }, origin, {}, { navigate: path => paths.push(path) }, owner.signal)
  function send(overrides, message) {
    const data = { type: 'postmessage-rpc', channel: 'agy-ext-extension-api', source: 'antigravity-iframe',
      requestId: 1, rpcPath: '/gemini_coder.agent_ui_toolkit.iframe.ExtensionApi/OnDidChangeUrl',
      payload: { path: '/c/session-one' }, ...message }
    events.dispatchEvent(Object.assign(new Event('message'), { origin, source: child, data, ...overrides }))
  }
  send({ source: {} })
  send({ origin: 'http://localhost:59124' })
  send({}, { channel: 'agy-ext-antigravity-api' })
  assert.equal(replies.length, 0)
  send()
  assert.deepEqual(paths, ['/c/session-one'])
  send({}, { rpcPath: '/gemini_coder.agent_ui_toolkit.iframe.ExtensionApi/OpenFile' })
  assert.equal(replies.at(-1).error, true)
  open('session-one')
  assert.deepEqual(replies.at(-1).payload, { cascadeId: 'session-one' })
  owner.abort()
  send()
  assert.equal(replies.length, 3)
})

test('Hub 仅在目标会话确实被占用时回到只读历史，其他冲突显示原始错误', async t => {
  const document = globalThis.document
  globalThis.document = { baseURI: 'http://localhost/' }
  t.after(() => { globalThis.document = document })
  const reasons = []
  const callbacks = { failed: message => reasons.push(message), occupied: () => reasons.push('只读') }
  const conflicts = [{ error: '旧配置尚未释放' }, { error: '另一端正在处理', code: 'antigravity/occupied' }]
  t.mock.method(globalThis, 'fetch', () => Response.json(conflicts.shift(), { status: 409 }))
  for (let i = 0; i < 2; i++) {
    await openAntigravityFrame({}, { id: 'fixture' }, { sessionId, cwd: process.cwd() }, 'light', callbacks, t.signal)
  }
  assert.deepEqual(reasons, ['旧配置尚未释放', '只读'])
})

async function fixture(t) {
  await mkdir('.runtime', { recursive: true })
  const root = await mkdtemp(join(process.cwd(), '.runtime/agy-web-'))
  const cwd = join(root, '测试 #1')
  const home = join(root, '.gemini', 'antigravity-cli')
  await mkdir(join(home, 'conversations'), { recursive: true })
  await mkdir(cwd)
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
    parent_conversation_id TEXT, status TEXT, not_fully_idle INT, killed INT, last_modified_time TEXT, step_count INT, preview TEXT)`)
  const owner = new AbortController()
  const launches = []
  const config = { ...preset, id: 'fixture', env: { HOME: root } }
  const runtime = createAcpRuntime([config], owner.signal, {
    spawn(options) {
      if (options.argv[1] === 'acp') {
        const ctx = new Context()
        t.after(() => ctx.fiber.dispose())
        const { command, args, env } = fixtureAgent(join(root, 'agent.jsonl'), 'antigravity').configuration
        return new LocalSubprocessRuntime(ctx).spawn({ ...options, argv: [command, ...args], env: { ...options.env, ...env } })
      }
      assert.equal(options.argv[1], '--hub')
      const port = options.argv.find(arg => arg.startsWith('--hub-port=')).split('=')[1]
      const stdout = new PassThrough()
      const done = Promise.withResolvers()
      options.signal.addEventListener('abort', () => { stdout.end(); done.resolve({}) })
      launches.push({ ...options, exit: () => done.resolve({}) })
      stdout.write('old http://127.0.0.1:1/#wrong\n')
      stdout.write('Only local http://localhost:' + port + '/#test-')
      stdout.write('startup\n')
      return { stdout, done: done.promise }
    },
  })
  const requests = acpRequests(t, runtime.routes, owner)
  t.after(async () => {
    owner.abort()
    db.close()
    await rm(root, { recursive: true, force: true })
  })
  const post = (sessionId, fields, signal) => requests.fetch('hub', {}, { method: 'POST', signal,
    body: JSON.stringify({ agentId: 'fixture', sessionId, cwd, ...fields }) })
  async function open(sessionId, fields) {
    const controller = new AbortController()
    const response = await post(sessionId, fields, controller.signal)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    const reader = response.body.getReader()
    const data = JSON.parse(new TextDecoder().decode((await reader.read()).value))
    return { ...data, close: () => controller.abort() }
  }
  function add(id, parent = '', path = cwd) {
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, 0, ?, 2, '短预览')")
      .run(id, '测试标题', JSON.stringify([pathToFileURL(path).href]), parent, new Date().toISOString())
  }
  return { ...requests, post, open, db, launches, runtime, config, add, cwd, home }
}

test('从 ACP 切到 Web UI 时保留原审批，允许其他会话和草稿立即打开，审批结束后原会话可重连', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const { cwd, config, runtime } = f
  runtime.setAgents([{ ...config, connection: 'acp' }])
  const { session } = await f.action({ action: 'new', cwd })
  const id = session.sessionId
  f.add(id)
  f.add('other')
  const read = await f.watch(id, config.id, t.signal, false, cwd)
  await f.action({ ...prompt(id, 'before-switch', 'approval'), cwd })
  const { permissions: [pending] } = await read(row => row.permissions.length > 0)

  const draft = 'web-new-' + randomUUID()
  runtime.setAgents([{ ...config, env: { ...config.env, USER: 'another' } }])
  const switching = await f.post(draft)
  assert.equal(switching.status, 409)
  assert.match((await switching.json()).error, /上一次配置/)

  runtime.setAgents([config])
  const view = await f.open(draft)
  // 旧 ACP 进程看不到 Hub 刚写入的目录。没有正文时，观察也不能触发旧 ACP 的 session/load。
  const list = await f.json('sessions', { agentId: config.id, web: '1' })
  assert.ok(list.sessions.some(row => row.sessionId === 'other'))
  const history = await f.watch('other', config.id, t.signal, false, cwd)
  const snapshot = await history(row => row.status !== 'opening')
  assert.equal(snapshot.status, 'idle')
  const other = await f.open('other')
  const busy = await f.post(id)
  assert.equal(busy.status, 409)
  assert.equal((await busy.json()).code, 'antigravity/occupied')
  assert.equal(f.launches.length, 1)
  await f.action({ action: 'permission', sessionId: id, requestId: pending.requestId })
  await read(row => row.log.some(entry => entry.kind === 'done' && entry.stopReason === 'cancelled'))
  assert.equal(runtime.workspace(config.id, 'other'), cwd)
  const resumed = await f.open(id)
  const again = await f.open('other')
  assert.notEqual(again.view, other.view)
  assert.equal(again.url, other.url)
  again.close()
  view.close()
  other.close()
  resumed.close()
})

test('Web 目录与历史不启动 ACP，首发按实际工作区登记，目录不泄露启动地址', async t => {
  const f = await fixture(t)
  const list = () => f.json('sessions', { agentId: 'fixture', web: '1' })
  assert.deepEqual((await list()).sessions, [])
  assert.equal(f.launches.length, 0)
  const draft = 'web-new-' + randomUUID()
  const view = await f.open(draft)
  assert.match(view.url, /#test-startup$/)
  assert.equal(view.workspaceUri, pathToFileURL(f.cwd).href)
  assert.equal(f.launches[0].cwd, f.cwd)
  const claim = f.post('created', { view: view.view })
  await delay(50)
  f.add('created')
  f.add('child', 'created')
  f.add('other', '', process.cwd())
  f.db.exec("UPDATE conversation_summaries SET title='' WHERE conversation_id='other'")
  assert.equal((await f.post('other', { view: view.view })).status, 409)
  assert.equal((await f.post('child', {})).status, 404)
  assert.equal((await f.post('not-found', {})).status, 404)
  assert.equal((await f.post('created', { view: 'unknown' })).status, 409)
  const attached = await claim
  assert.equal((await attached.json()).session.sessionId, 'created')
  const result = await list()
  const info = result.sessions.find(row => row.sessionId === 'created')
  assert.equal(info.cwd, f.cwd)
  assert.equal(info.title, '测试标题')
  assert.equal(result.sessions.find(row => row.sessionId === 'other').title, '短预览')
  assert.equal(info.hubActive, true)
  const denied = await f.action({ action: 'options', sessionId: 'created', cwd: f.cwd }, 409)
  assert.match(denied.error, /Web UI/)
  assert.equal(result.sessions.find(row => row.sessionId === 'child').parentId, 'created')
  assert.doesNotMatch(JSON.stringify(result), /test-startup/)
  const logs = join(f.home, 'brain', 'created', '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript_full.jsonl'), input(0, 'Hello') + step(1, 'PLANNER_RESPONSE', 'world'))
  const read = await f.watch('created', 'fixture', undefined, false, f.cwd)
  const snapshot = await read(row => row.status === 'idle')
  assert.equal(snapshot.log.at(-1).update.content.text, 'world')
  const second = await f.open('created')
  assert.equal(second.url, view.url)
  assert.equal(f.launches.length, 1)
  view.close()
  second.close()
})

test('Web 目录按 agy 查看记录确认对应的活动，已载入的会话也能收到回执', async t => {
  const f = await fixture(t)
  f.add(sessionId)
  const list = async () => (await f.json('sessions', { agentId: 'fixture', web: '1' })).sessions[0]
  assert.equal((await list()).readThrough, undefined)
  const read = await f.watch(sessionId, 'fixture', t.signal, false, f.cwd)
  await read(row => row.status !== 'opening')
  f.db.exec('ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB')
  const time = 1798000000123
  function view(nanos, unread = false) {
    const raw = protobuf.Writer.create().uint32(122).fork().uint32(58).fork()
      .uint32(8).uint64(1798000000).uint32(16).uint32(nanos).ldelim().uint32(64).bool(unread).ldelim().finish()
    f.db.prepare('UPDATE conversation_summaries SET raw_summary=?, last_modified_time=?')
      .run(raw, new Date(time).toISOString())
  }
  view(122000000)
  assert.equal((await list()).readThrough, undefined)
  view(500000000, true)
  assert.equal((await list()).readThrough, undefined)
  view(500000000)
  const seen = await list()
  assert.equal(seen.readThrough, time)
  assert.equal(seen.raw_summary, undefined)
  assert.equal(f.launches.length, 0)
})

test('只有定时器占用时 Web 目录显示空闲，原生摘要未变化的唤醒也会通知其他页面', { timeout: 4000 }, async t => {
  const f = await fixture(t)
  f.add(sessionId)
  f.db.exec('UPDATE conversation_summaries SET not_fully_idle=1, step_count=4')
  const logs = join(f.home, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const file = join(logs, 'transcript_full.jsonl')
  await writeFile(file, input(0, 'start') + step(1, 'PLANNER_RESPONSE', undefined, {
    tool_calls: [{ name: 'schedule', args: { DurationSeconds: 30 } }],
  }) + background(2) + step(3, 'PLANNER_RESPONSE', 'registered'))
  using db = new DatabaseSync(join(f.home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
  db.prepare('INSERT INTO steps VALUES (2, 132, 2, ?)').run(protobuf.Writer.create().uint32(10).fork()
    .uint32(8).uint64(1700000002).ldelim().finish())
  const list = async () => (await f.json('sessions', { agentId: 'fixture', web: '1' })).sessions[0]
  assert.equal((await list()).running, true)
  const read = await f.watch(sessionId, 'fixture', t.signal, false, f.cwd)
  await read(row => row.agyProgress?.kind === 'scheduled')
  assert.equal((await list()).running, false)
  const catalog = await f.fetch('watch', { agentId: 'fixture', catalog: 1 }, { signal: t.signal })
  const reader = catalog.body.getReader()
  t.after(() => reader.cancel())
  await appendFile(file, notification(4, sessionId + '/task-2', 'wake'))
  await read(row => row.info.running)
  assert.equal((await reader.read()).done, false)
  assert.equal((await list()).running, true)
  await appendFile(file, step(5, 'PLANNER_RESPONSE', 'checked'))
  await read(row => row.agyProgress?.kind === 'scheduled')
  assert.equal((await reader.read()).done, false)
  assert.equal((await list()).running, false)
})

test('切走后仅步骤库变化也能通知目录区分 MCP 审批、提问和普通生成', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  f.add(sessionId)
  f.add('other')
  f.db.exec('UPDATE conversation_summaries SET not_fully_idle=1')
  using db = new DatabaseSync(join(f.home, 'conversations', sessionId + '.db'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
    + 'INSERT INTO steps VALUES (0, 14, 3, NULL), (1, 15, 8, NULL)')
  const view = await f.open(sessionId)
  view.close()
  const list = async () => (await f.json('sessions', { agentId: 'fixture', web: '1' })).sessions
  const catalog = await f.fetch('watch', { agentId: 'fixture', catalog: 1 }, { signal: t.signal })
  const reader = catalog.body.getReader()
  t.after(() => reader.cancel())
  const current = async () => {
    const rows = await list()
    assert.equal(rows.find(row => row.sessionId === 'other').webWaiting, undefined)
    assert.doesNotMatch(JSON.stringify(rows), /private-argument|call_mcp_tool/)
    return rows.find(row => row.sessionId === sessionId)
  }
  await reader.read()
  assert.equal((await current()).webWaiting, undefined)
  // agy 1.6.1 的 metadata.toolCall 只需工具名，不能把参数送进目录。
  const tool = name => protobuf.Writer.create().uint32(34).fork()
    .uint32(18).string(name).uint32(26).string('private-argument').ldelim().finish()
  const add = db.prepare('INSERT INTO steps VALUES (?, 132, 9, ?)')
  db.exec('UPDATE steps SET status=3 WHERE idx=1')
  add.run(2, tool('call_mcp_tool'))
  await reader.read()
  assert.equal((await current()).webWaiting, 'approval')
  add.run(3, tool('ask_question'))
  await reader.read()
  assert.equal((await current()).webWaiting, 'question')
  db.exec('UPDATE steps SET status=7 WHERE idx=3')
  await reader.read()
  assert.equal((await current()).webWaiting, 'approval')
  db.exec('UPDATE steps SET status=7 WHERE idx=2')
  await reader.read()
  const resumed = await current()
  assert.equal(resumed.running, true)
  assert.equal(resumed.webWaiting, undefined)
})

test('Hub 只为本来源持有的会话恢复已有审批，进程退出后撤下等待标记', async t => {
  const f = await fixture(t)
  f.add(sessionId)
  f.runtime.setAgents([f.config, { ...f.config, id: 'another' }])
  using db = new DatabaseSync(join(f.home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);'
    + 'INSERT INTO steps VALUES (0, 14, 3), (1, 15, 3), (2, 132, 9)')
  const current = async (agentId = 'fixture') => (await f.json('sessions', { agentId, web: '1' })).sessions[0]
  assert.equal((await current()).webWaiting, undefined)
  await f.open(sessionId)
  assert.equal((await current()).webWaiting, 'approval')
  assert.equal((await current()).running, true)
  const other = await current('another')
  assert.equal(other.hubActive, true)
  assert.equal(other.webWaiting, undefined)
  f.launches[0].exit()
  await delay(0)
  assert.equal((await current()).webWaiting, undefined)
})

test('后台唤醒后模型只调用工具，摘要追上工具结果时释放 Hub，未决审批仍保留', { timeout: 16000 }, async t => {
  const f = await fixture(t)
  f.add(sessionId)
  const logs = join(f.home, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const command = { tool_calls: [{ name: 'run_command' }] }
  const task = sessionId + '/task-2'
  await writeFile(join(logs, 'transcript_full.jsonl'), input(0, 'start') + step(1, 'PLANNER_RESPONSE', '', command)
    + background(2) + notification(3, task, 'Task id "' + task + '" finished with result:')
    + step(4, 'PLANNER_RESPONSE', '', command) + step(5, 'GENERIC', 'ok'))
  f.db.exec('UPDATE conversation_summaries SET step_count=6')
  using db = new DatabaseSync(join(f.home, 'conversations', sessionId + '.db'))
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);'
    + 'INSERT INTO steps VALUES (4,15,3),(5,132,3),(6,132,9)')
  const view = await f.open(sessionId)
  view.close()
  await delay(5400)
  assert.equal(f.runtime.active, true)
  db.exec('DELETE FROM steps WHERE idx=6')
  await delay(5500)
  assert.equal(f.runtime.active, false)
})

test('同一会话并发只启动一次，关页等待审批时保留 Hub，收尾后回收', { timeout: 18000 }, async t => {
  const f = await fixture(t)
  f.add('pending')
  const [one, two] = await Promise.all([f.open('pending'), f.open('pending')])
  assert.notEqual(one.view, two.view)
  assert.equal(one.url, two.url)
  assert.equal(f.launches.length, 1)
  f.db.exec('UPDATE conversation_summaries SET not_fully_idle=1')
  one.close()
  two.close()
  await delay(5400)
  assert.equal(f.launches[0].signal.aborted, false)
  const rejection = await f.action({ action: 'prompt', requestId: 'conflicting',
    sessionId: 'pending', cwd: f.cwd, content: [{ type: 'text', text: '不要投递' }] }, 409)
  assert.match(rejection.error, /Web UI/)
  f.runtime.setAgents([])
  assert.equal(f.runtime.drainingAgents()[0].connection, 'web-ui')
  const draining = await f.json('sessions', { agentId: 'fixture', web: '1' })
  assert.deepEqual(draining.sessions.map(row => row.sessionId), ['pending'])
  assert.equal((await f.post('web-new-' + randomUUID())).status, 404)
  const again = await f.open('pending')
  assert.equal(again.url, one.url)
  assert.equal(f.runtime.active, true)
  again.close()
  f.db.exec('UPDATE conversation_summaries SET not_fully_idle=0')
  await delay(5400)
  assert.equal(f.launches[0].signal.aborted, true)
  assert.equal(f.runtime.active, false)
  assert.deepEqual(f.runtime.drainingAgents(), [])
})

test('刚首发就切走，归属核对仍等原生摘要，重连不另开 Hub', async t => {
  const f = await fixture(t)
  const initial = await f.open('web-new-' + randomUUID())
  const request = new AbortController()
  const pending = f.post('posted', { view: initial.view }, request.signal)
  await delay(40)
  initial.close()
  request.abort()
  f.add('posted')
  assert.equal((await pending).status, 200)
  assert.equal(f.runtime.workspace('fixture', 'posted'), f.cwd)
  const again = await f.open('posted')
  assert.equal(initial.url, again.url)
  assert.equal(f.launches.length, 1)
  again.close()
})

test('并发跨工作区共用进程，配置换代后旧视图仅保留原会话，进程退出可重启', async t => {
  const f = await fixture(t)
  f.add('one')
  f.add('two', '', process.cwd())
  f.add('three')
  const [one, two] = await Promise.all([f.open('one'), f.open('two', { cwd: process.cwd() })])
  assert.equal(one.url, two.url)
  assert.notEqual(one.view, two.view)
  assert.equal(two.workspaceUri, pathToFileURL(process.cwd()).href)
  assert.equal(f.launches.length, 1)
  assert.equal((await f.post('one', { cwd: process.cwd() })).status, 409)
  f.runtime.setAgents([{ ...f.config, name: 'renamed' }])
  const again = await f.open('one')
  assert.equal(again.url, one.url)
  f.runtime.setAgents([{ ...f.config, env: { ...f.config.env, LANG: 'C' } }])
  const next = await f.open('three')
  assert.equal(f.launches.length, 2)
  assert.equal(f.launches[0].signal.aborted, false)
  assert.equal(f.launches[1].env.LANG, 'C')
  f.launches[1].exit()
  await delay(0)
  const retried = await f.open('three')
  assert.equal(f.launches.length, 3)
  for (const view of [one, two, again, next, retried]) view.close()
})

test('关页逐条释放，原生锁保留占用，外部续聊换进程时不影响其他会话', { timeout: 20000 }, async t => {
  const f = await fixture(t)
  const active = async () => (await f.json('sessions', { agentId: 'fixture', web: '1' }))
    .sessions.filter(row => row.hubActive).map(row => row.sessionId).sort()
  for (const id of ['one', 'two', 'three', 'four']) f.add(id)
  const [one, two, three, four, secondTab] = await Promise.all(['one', 'two', 'three', 'four', 'two'].map(id => f.open(id)))
  let lock
  if (process.platform !== 'win32') {
    await mkdir(join(f.home, 'presence'))
    lock = await open(join(f.home, 'presence', 'three.lock'), 'w')
    t.after(() => lock.close())
    await tryLockExclusive(lock.fd)
  }
  one.close()
  two.close()
  three.close()
  four.close()
  await delay(5500)
  assert.deepEqual(await active(), lock ? ['three', 'two'] : ['two'])
  await lock?.close()
  const same = await f.open('four')
  assert.equal(same.url, one.url)
  assert.equal(f.launches.length, 1)
  f.db.exec("UPDATE conversation_summaries SET step_count=4 WHERE conversation_id='one'")
  const newer = await f.open('one')
  assert.equal(f.launches.length, 2)
  assert.equal(f.launches[0].signal.aborted, false)
  const back = await f.open('two')
  assert.equal(back.url, two.url)
  for (const view of [same, secondTab, back, newer]) view.close()
  await delay(5600)
  assert.deepEqual(await active(), [])
  assert.equal(f.runtime.active, false)
  assert.equal(f.launches[0].signal.aborted, true)
  assert.equal(f.launches[1].signal.aborted, false)
  const warm = await f.open('one')
  assert.equal(warm.url, newer.url)
  assert.equal(f.launches.length, 2)
  warm.close()
})

function navigationFixture(t) {
  const previous = { window: globalThis.window, document: globalThis.document }
  const events = globalThis.window = new EventTarget()
  globalThis.document = { baseURI: 'http://localhost/' }
  t.after(() => Object.assign(globalThis, previous))
  let url = 'http://localhost:3333/#test'
  const loads = [], requested = [], ready = [], adopted = [], drafts = [], views = [], messages = []
  let discarded = 0
  const origin = () => new URL(url).origin
  const frame = {
    removeAttribute(name) { assert.equal(name, 'src') },
    contentWindow: { postMessage(message) {
      if (message.channel !== 'agy-ext-antigravity-api') return
      messages.push(message)
      if (message.rpcPath.endsWith('/OpenConversation')) requested.push(message.payload.cascadeId)
    } },
    set src(value) { loads.push(new URL(value)) },
  }
  const receive = (method, payload) => events.dispatchEvent(Object.assign(new Event('message'), {
    source: frame.contentWindow, origin: new URL(url).origin,
    data: { source: 'antigravity-iframe', type: 'postmessage-rpc', channel: 'agy-ext-extension-api',
      requestId: 1, rpcPath: '/gemini_coder.agent_ui_toolkit.iframe.ExtensionApi/' + method, payload },
  }))
  const navigate = id => receive('OnDidChangeUrl', { path: id ? '/c/' + id : '/' })
  function reply(path, request = messages.at(-1)) {
    events.dispatchEvent(Object.assign(new Event('message'), {
      source: frame.contentWindow, origin: origin(),
      data: { ...request, source: 'antigravity-iframe', error: false, payload: { path } },
    }))
  }
  t.mock.method(globalThis, 'fetch', (_, { signal, body }) => {
    const { view, sessionId, cwd } = JSON.parse(body)
    if (view) return Response.json({ session: { sessionId } })
    views.push({ sessionId, signal })
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ url, view: sessionId, workspaceUri: pathToFileURL(cwd).href }) + '\n'))
      signal.addEventListener('abort', () => controller.close())
    } }))
  })
  let owner
  const connections = []
  async function select(id, cwd = process.cwd()) {
    owner?.abort()
    owner = new AbortController()
    connections.push(openAntigravityFrame(frame, { id: 'fixture' }, { sessionId: id, cwd }, 'light', {
      ready: confirmed => { if (confirmed) ready.push(id) },
      adopt: row => adopted.push(row.sessionId), draft: same => drafts.push([id, same]), failed: assert.fail,
    }, owner.signal))
    await delay(0)
  }
  function leave() {
    owner.abort()
    parkAntigravityFrame(frame, () => { discarded++ })
  }
  t.after(() => { owner?.abort(); disposeAntigravityFrame(frame); return Promise.all(connections) })
  return { select, leave, loads, views, requested, ready, adopted, drafts, messages, receive, reply, navigate,
    replace() { url = 'http://localhost:3334/#replacement' }, discarded: () => discarded }
}

test('侧栏连续选择只排队最后目标，进程变化时重新直达', async t => {
  const { select, loads, requested, ready, adopted, drafts, receive, reply, navigate, replace } = navigationFixture(t)
  await select('one')
  receive('OnAntigravityReady')
  navigate('one')
  await select('two')
  assert.deepEqual(requested, ['two'])
  assert.equal(loads.length, 1)
  navigate('one')
  receive('OnDidSendChatMessage', { cascadeId: 'one' })
  await delay(0)
  assert.deepEqual(ready, ['one'])
  assert.deepEqual(adopted, [])
  navigate('two')
  assert.deepEqual(ready, ['one', 'two'])
  await select('three')
  await select('skipped')
  await select('four')
  assert.deepEqual(requested, ['two', 'three'])
  navigate('three')
  assert.deepEqual(requested, ['two', 'three', 'four'])
  navigate('four')
  assert.deepEqual(loads.map(url => url.pathname), ['/c/one'])
  assert.deepEqual(ready, ['one', 'two', 'four'])
  replace()
  await select('five')
  assert.equal(loads.at(-1).pathname, '/c/five')
  assert.equal(loads.at(-1).port, '3334')
  receive('OnAntigravityReady')
  navigate('five')
  const draftId = 'web-new-' + randomUUID()
  await select(draftId)
  assert.equal(loads.at(-1).pathname, '/')
  receive('OnAntigravityReady')
  receive('OnDidStartConversation', { cascadeId: 'new' })
  navigate('new')
  await delay(0)
  assert.deepEqual(adopted, ['new'])
  assert.equal(loads.length, 3)
  navigate()
  reply('/')
  assert.deepEqual(drafts, [[draftId, true]])
  await select('web-new-' + randomUUID())
  assert.equal(loads.length, 3)
  const other = join(process.cwd(), 'other')
  await select('six', other)
  navigate('six')
  navigate()
  reply('/')
  assert.deepEqual(drafts.at(-1), ['six', false])
  await select('web-new-' + randomUUID(), other)
  assert.equal(loads.length, 4)
  assert.equal(loads.at(-1).searchParams.get('workspaceUri'), pathToFileURL(other).href)
})

test('离开 agy 退到首页并关闭视图，快速返回同一会话也必须等两次导航确认', async t => {
  const f = navigationFixture(t)
  await f.select('one')
  f.receive('OnAntigravityReady')
  f.navigate('one')
  f.leave()
  assert.equal(f.views[0].signal.aborted, true)
  const home = f.messages.at(-1)
  assert.ok(home.rpcPath.endsWith('/NewConversation'))
  assert.equal(home.payload.workspaceUri, pathToFileURL(process.cwd()).href)
  await f.select('two')
  await f.select('one')
  assert.deepEqual(f.views.map(v => v.signal.aborted), [true, true, false])
  f.reply('/', home)
  f.navigate('one')
  assert.deepEqual(f.requested, [])
  f.navigate()
  assert.deepEqual(f.requested, ['one'])
  f.receive('OnDidSendChatMessage', { cascadeId: 'late' })
  assert.deepEqual(f.ready, ['one'])
  f.navigate('one')
  assert.deepEqual(f.ready, ['one', 'one'])
  f.navigate()
  f.reply('/c/one')
  f.navigate('late')
  f.reply('/c/one')
  await delay(0)
  assert.deepEqual(f.drafts, [])
  assert.deepEqual(f.adopted, [])
  assert.equal(f.loads.length, 1)
})

test('后台首页不创建草稿，Hub 换代后重新加载，未确认初始路由或离开草稿时卸载', async t => {
  const f = navigationFixture(t)
  await f.select('one')
  f.receive('OnAntigravityReady')
  f.navigate()
  assert.deepEqual(f.ready, [])
  assert.equal(f.drafts.length, 0)
  f.leave()
  assert.equal(f.discarded(), 1)
  await f.select('two')
  f.receive('OnAntigravityReady')
  f.navigate('two')
  f.leave()
  f.navigate()
  f.receive('OnDidStartConversation', { cascadeId: 'late' })
  assert.equal(f.drafts.length, 0)
  f.replace()
  await f.select('three')
  assert.equal(f.loads.at(-1).port, '3334')
  assert.equal(f.loads.at(-1).pathname, '/c/three')
  await f.select('web-new-' + randomUUID())
  f.receive('OnAntigravityReady')
  f.navigate()
  f.leave()
  assert.equal(f.discarded(), 2)
  assert.deepEqual(f.adopted, [])
})

test('退回首页超时销毁隐藏页，导航超时只加载最新目标', async t => {
  const f = navigationFixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.select('one')
  f.receive('OnAntigravityReady')
  f.navigate('one')
  f.leave()
  t.mock.timers.tick(5000)
  assert.equal(f.discarded(), 1)
  await f.select('two')
  f.receive('OnAntigravityReady')
  f.navigate('two')
  await f.select('three')
  await f.select('four')
  t.mock.timers.tick(5000)
  assert.deepEqual(f.loads.map(url => url.pathname), ['/c/one', '/c/two', '/c/four'])
  f.receive('OnAntigravityReady')
  f.navigate('four')
  assert.deepEqual(f.ready, ['one', 'two', 'four'])
})

test('退回首页后忽略过期路由，后台确实重新打开历史时卸载', async t => {
  const f = navigationFixture(t)
  await f.select('one')
  f.receive('OnAntigravityReady')
  f.navigate('one')
  f.leave()
  f.navigate()
  f.navigate('one')
  f.reply('/')
  assert.equal(f.discarded(), 0)
  f.navigate('two')
  f.reply('/c/two')
  assert.equal(f.discarded(), 1)
  assert.deepEqual(f.drafts, [])
  assert.deepEqual(f.adopted, [])
})

test('回切后等不到首页确认时只重载当前目标，旧页核对回执不能创建草稿', async t => {
  const f = navigationFixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.select('one')
  f.receive('OnAntigravityReady')
  f.navigate('one')
  f.navigate()
  const stale = f.messages.at(-1)
  f.leave()
  await f.select('two')
  f.reply('/', stale)
  assert.deepEqual(f.drafts, [])
  t.mock.timers.tick(5000)
  assert.deepEqual(f.loads.map(url => url.pathname), ['/c/one', '/c/two'])
  assert.equal(f.discarded(), 0)
  f.receive('OnAntigravityReady')
  f.navigate('two')
  assert.deepEqual(f.ready, ['one', 'two'])
})
