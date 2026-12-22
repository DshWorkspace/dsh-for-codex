import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { openAcpSettings } from '../src/host/acp-settings.mjs'
import { openAcpClient } from '../src/host/acp/service-client.mjs'
import { connectAcpService, serviceCall } from '../src/host/acp/service-launch.mjs'
import { identity, protocol, serviceLocation } from '../src/host/acp/service-protocol.mjs'
import { acpRequests, assertProcessExited, fixtureAgent, finished, prompt } from './support/acp-agent.mjs'
import { createLocalAttachmentStore } from './support/dsh-attachments.mjs'

const cwd = process.cwd()
const agentId = 'fixture'
const sessionId = 'existing'
const id = 'acp:fixture:existing'
const options = { timeout: 20_000 }

async function fixture(t, capabilities) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(cwd, '.runtime', 'acp-service-'))
  const profile = { dir, installAnchor: fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json')) }
  const location = await serviceLocation(profile)
  const file = join(dir, 'agent.jsonl')
  const agent = fixtureAgent(file, capabilities)
  const attachments = await createLocalAttachmentStore(dir)
  const pid = async () => Number(await readFile(location.lock + '.lock', 'utf8'))
  const clients = []
  t.after(async () => {
    for (const owner of clients) owner.abort()
    const service = await pid().catch(error => { if (error.code !== 'ENOENT') throw error })
    if (service) {
      try { process.kill(service, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      await assertProcessExited(service, 5000)
    }
    await rm(dir, { recursive: true })
  })

  async function open(agents = [agent.configuration]) {
    const owner = new AbortController()
    clients.push(owner)
    const settings = await openAcpSettings(profile, agents)
    const warnings = []
    const runtime = await openAcpClient(profile, settings, owner.signal, attachments, message => warnings.push(message))
    assert.deepEqual(warnings, [])
    const update = async input => {
      const response = await settings.route.fetch(new Request('http://localhost/api/acp/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: settings.revision, action: 'update', id: agentId, ...input }),
      }))
      assert.equal(response.status, 200)
      assert.deepEqual(warnings, [])
    }
    return { ...acpRequests(t, runtime.routes, owner), ...runtime, update, close: () => owner.abort() }
  }
  return { profile, ...agent, open, pid, location, gate: () => writeFile(file + '.gate', '') }
}

test('Hub 入口只接受同源回环请求，Host 重启后复用待交互进程且入口不进入目录', {
  ...options, skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  const { dir } = f.profile
  const home = join(dir, '.gemini', 'antigravity-cli')
  await mkdir(home, { recursive: true })
  using db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, '
    + 'status TEXT, not_fully_idle INT, killed INT, last_modified_time TEXT, parent_conversation_id TEXT, preview TEXT)')
  db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Hub', ?, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, ?, '', '')")
    .run(sessionId, JSON.stringify([pathToFileURL(dir).href]), new Date().toISOString())
  const command = join(dir, 'agy')
  await writeFile(command, `#!/usr/bin/env node
    const port = process.argv.find(arg => arg.startsWith('--hub-port=')).split('=')[1]
    console.log('http://localhost:' + port + '/#private-' + process.pid)
    setInterval(() => {}, 1000)
  `, { mode: 0o700 })
  const config = [{ id: agentId, name: 'AGY', command, args: ['acp'], env: { HOME: dir }, connection: 'web-ui' }]
  const first = await f.open(config)
  const open = (host, origin, authority = 'localhost:3500') => host.fetch('hub', {}, {
    method: 'POST', headers: { host: authority, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId, sessionId, cwd: dir }),
  })
  for (const origin of ['http://dsh.test', 'null', 'http://localhost:3600']) {
    assert.equal((await open(first, origin)).status, 403)
  }
  assert.equal((await open(first, 'http://dsh.test', 'dsh.test')).status, 403)
  async function entry(host) {
    const res = await open(host, 'http://localhost:3500')
    assert.equal(res.status, 200)
    const stream = res.body.pipeThrough(new TextDecoderStream()).getReader()
    t.after(() => stream.cancel().catch(() => {}))
    return JSON.parse((await stream.read()).value)
  }
  const initial = await entry(first)
  assert.match(initial.url, /#private-/)
  first.close()
  await delay(5700)
  const next = await f.open(config)
  const resumed = await entry(next)
  assert.equal(resumed.url, initial.url)
  assert.equal(resumed.workspaceUri, initial.workspaceUri)
  assert.notEqual(resumed.view, initial.view)
  const catalog = await next.json('sessions', { agentId, web: '1' })
  assert.equal(catalog.sessions[0].hubActive, true)
  assert.ok(!JSON.stringify(catalog).includes('private-'))
})

test('工具执行时退出整个 Host，离线输出、审批、排队与去重留在原连接', options, async t => {
  const f = await fixture(t)
  const program = `
    import { openAcpSettings } from './src/host/acp-settings.mjs'
    import { openAcpClient } from './src/host/acp/service-client.mjs'
    import { acpRequests, fixtureAgent, prompt } from './test/support/acp-agent.mjs'
    const profile = { dir: process.argv[1], installAnchor: process.argv[2] }
    const agent = fixtureAgent(profile.dir + '/agent.jsonl')
    const settings = await openAcpSettings(profile, [agent.configuration])
    const owner = new AbortController()
    const client = await openAcpClient(profile, settings, owner.signal, undefined, console.error)
    const { action, json } = acpRequests(null, client.routes, owner)
    await json('sessions', { agentId: 'fixture' })
    await action(prompt('existing', 'first', 'offline-tool'))
    await agent.waitForMessage(row => row.method === 'tool-start')
    await action(prompt('existing', 'second', 'queued 1'))
    await action(prompt('existing', 'third', 'queued 2'))
    process.exit(0)
  `
  await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', program, f.profile.dir, f.profile.installAnchor], { signal: t.signal })
  const service = await f.pid()
  await f.gate()
  await f.waitForMessage(row => row.method === 'tool-finish')
  await delay(5300)
  const host = await f.open()
  assert.equal(await f.pid(), service)
  const page = new AbortController()
  const watch = await host.watch(sessionId, agentId, page.signal)
  const state = await watch(() => true)
  assert.equal(state.log.at(-1).update.content.text, 'offline output')
  assert.deepEqual(state.queue.map(row => row.requestId), ['second', 'third'])
  const [{ requestId }] = state.permissions
  page.abort()
  const refresh = await host.watch(sessionId)
  assert.equal((await refresh(() => true)).permissions[0].requestId, requestId)
  host.close()
  const next = await f.open()
  const observe = await next.watch(sessionId)
  assert.equal((await observe(() => true)).permissions[0].requestId, requestId)
  await next.action(prompt(sessionId, 'first', 'offline-tool'))
  await next.action(prompt(sessionId, 'first', 'different'), 409)
  await next.action({ action: 'permission', sessionId, requestId, optionId: 'allow-native' })
  const result = await observe(finished(3))
  assert.deepEqual(result.acceptedRequestIds, ['first', 'second', 'third'])
  const log = await f.messages()
  assert.equal(log.filter(row => row.method === 'spawn').length, 1)
  assert.equal(log.filter(row => row.method === 'load').length, 1)
  assert.equal(log.find(row => row.method === 'permission').outcome.optionId, 'allow-native')
  assert.deepEqual(log.filter(row => row.method === 'prompt').map(row => row.text), ['offline-tool', 'queued 1', 'queued 2'])
  assert.ok(!log.some(row => ['new', 'cancel', 'config'].includes(row.method)))
  next.close()
  await assertProcessExited(service, 9000)
  await assertProcessExited(log.find(row => row.method === 'spawn').pid)
})

test('按需启动、并发互斥、不同 Profile 与密钥隔离，协议冲突不接管旧实例', options, async t => {
  const [a, b] = await Promise.all([fixture(t), fixture(t)])
  const empty = await a.open([])
  assert.deepEqual(await empty.json('agents'), { agents: [] })
  await assert.rejects(a.pid(), { code: 'ENOENT' })
  empty.close()
  const [one, two, other] = await Promise.all([a.open(), a.open(), b.open()])
  await Promise.all([one, two, other].map(host => host.json('sessions', { agentId })))
  const service = await a.pid()
  assert.notEqual(service, await b.pid())
  assert.equal((await a.messages()).filter(row => row.method === 'spawn').length, 1)
  assert.equal((await b.messages()).filter(row => row.method === 'spawn').length, 1)
  await one.action(prompt(sessionId, 'request', 'approval'))
  const pending = await (await two.watch(sessionId))(state => state.permissions.length)
  const otherState = await (await other.watch(sessionId))(state => state.status === 'idle')
  assert.deepEqual(otherState.permissions, [])
  const key = await readFile(a.location.credential)
  await writeFile(a.location.credential, randomBytes(32))
  await assert.rejects(connectAcpService(a.profile, true, t.signal), { status: 503 })
  await writeFile(a.location.credential, key)
  const probe = await connectAcpService(a.profile, true, t.signal)
  const result = await serviceCall(probe, '/hello', { identity, protocol: protocol + 1, build: 'new' }, t.signal)
  assert.equal(result.retiring, false)
  await assert.rejects(serviceCall(probe, '/configure', { agents: [] }, t.signal), { status: 503 })
  probe.destroy()
  assert.equal(await a.pid(), service)
  await two.action({ action: 'permission', sessionId, requestId: pending.permissions[0].requestId, optionId: 'reject-native' })
})

test('切换来源时保留原审批，停用期间的重连和重新启用不会自动发送暂停消息', options, async t => {
  const f = await fixture(t)
  const first = await f.open()
  await first.json('sessions', { agentId })
  const read = await first.watch(sessionId)
  await first.action(prompt(sessionId, 'first', 'approval'))
  const [{ requestId }] = (await read(state => state.permissions.length)).permissions
  await first.action(prompt(sessionId, 'later', 'queued'))
  await first.update({ enabled: false })
  first.close()
  const next = await f.open()
  assert.deepEqual(next.drainingAgents(), [{ id: agentId, name: f.configuration.name }])
  const watch = await next.watch(sessionId)
  assert.equal((await watch(() => true)).permissions[0].requestId, requestId)
  await next.action({ action: 'permission', sessionId, requestId, optionId: 'allow-native' })
  await watch(finished(1))
  await next.update({ enabled: true })
  const reopened = await next.watch(sessionId)
  const state = await reopened(value => value.status === 'idle')
  assert.ok(state.queuePaused)
  assert.equal(state.queue[0].requestId, 'later')
  assert.equal((await f.messages()).filter(row => row.method === 'prompt').length, 1)
  await next.action({ action: 'queue', sessionId, change: { kind: 'resume' } })
  await f.waitForMessage(row => row.text === 'queued')
})

test('主轮次结束后的真实后台通知阻止空闲退出，完成后可独立回收', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  const service = await f.pid()
  await host.json('sessions', { agentId })
  await host.action(prompt(sessionId, 'job', 'background'))
  const state = await (await host.watch(sessionId))(finished(1))
  assert.equal(state.acpManagement.tasks[0].id, 'worker')
  host.close()
  await delay(5300)
  assert.equal(await f.pid(), service)
  await f.gate()
  await assertProcessExited(service, 9000)
})

test('计划等待 Host 保存身份，重连核对回执，不补发未确认的提交', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  const pending = { messageId: 'once', targetSessionId: id }
  await host.schedule.validate(id)
  let saved
  const save = async data => {
    assert.ok(!(await f.messages()).some(row => row.method === 'prompt'))
    saved = data
  }
  assert.ok(await host.schedule.send(id, 'scheduled', pending, false, save))
  assert.deepEqual(saved, pending)
  host.close()
  const next = await f.open()
  assert.ok(await next.schedule.send(id, 'scheduled', pending, true, save))
  await assert.rejects(next.schedule.send(id, 'lost', { messageId: 'unknown' }, true, save), /尚未确认/)
  assert.equal(await next.schedule.outstanding(id, pending.messageId), false)
  assert.deepEqual((await f.messages()).filter(row => row.method === 'prompt').map(row => row.text), ['scheduled'])
})

test('绑定与附件沿用原生归属，重连后的队列、导出和下载不依赖新插件的回执密钥', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  await host.json('sessions', { agentId })
  assert.deepEqual(await host.json('quota', { agentId }), { windows: [], retryAt: null })
  assert.equal(await host.workspace(agentId, sessionId), cwd)
  assert.equal(await host.workspace('other', sessionId), undefined)
  const query = { agentId, sessionId, name: 'example.txt' }
  const data = 'attachment data'
  const { value } = await (await host.fetch('file-upload', query, {
    method: 'POST', body: data, headers: { 'Content-Type': 'application/octet-stream' },
  })).json()
  const { attachmentId } = value.file
  const receipt = { type: 'file', receiptId: value.receiptId }
  const withFile = { ...prompt(sessionId, 'second', 'with file'), content: [{ type: 'text', text: 'with file' }, receipt] }
  await host.action({ ...withFile, sessionId: 'next-page' }, 400)
  await host.action({ ...withFile, content: [{ type: 'file', receiptId: 'fake' }], files: [['fake', {}]] }, 400)
  await host.action(prompt(sessionId, 'first', 'approval'))
  const [{ requestId }] = (await (await host.watch(sessionId))(state => state.permissions.length)).permissions
  await host.action(withFile)
  host.close()
  const next = await f.open()
  await next.action(withFile)
  const download = { ...query, attachmentId }
  assert.equal((await next.fetch('file-download', { ...download, agentId: 'other' })).status, 404)
  assert.equal(await (await next.fetch('file-download', download)).text(), data)
  const watch = await next.watch(sessionId)
  await next.action({ action: 'permission', sessionId, requestId, optionId: 'allow-native' })
  await watch(finished(2))
  assert.match(await (await next.fetch('session-export', query)).text(), /example.txt/)
  assert.equal(await (await next.fetch('file-download', download)).text(), data)
  assert.equal((await f.messages()).filter(row => row.text === 'with file').length, 1)
})

test('同版本覆盖安装后复用 Host 模块，重连时按新的服务代码替换空闲实例', options, async t => {
  const f = await fixture(t)
  // DSH 只重新加载改动的模块和它们的上游，未改的握手模块仍是原来那一份。
  const dir = join(f.profile.dir, 'plugin')
  await cp('src', join(dir, 'src'), { recursive: true })
  await cp('package.json', join(dir, 'package.json'))
  const { connectAcpService: connect } = await import(pathToFileURL(join(dir, 'src/host/acp/service-launch.mjs')))
  async function attach() {
    const session = await connect(f.profile, true, t.signal)
    try {
      return await f.pid()
    } finally {
      session.destroy()
    }
  }
  const old = await attach()
  assert.equal(await attach(), old)
  // 实际运行的审批转换在 acp 目录之外。只更新它也应替换旧实例。
  await appendFile(join(dir, 'src/host/mcp-elicitation.mjs'), '\nexport const revision = 2\n')
  const updated = await attach()
  assert.notEqual(updated, old)
  await assertProcessExited(old)
  assert.equal(await attach(), updated)
  await appendFile(join(dir, 'src/host/acp/session.mjs'), '\nexport const revision = 2\n')
  assert.notEqual(await attach(), updated)
  await assertProcessExited(updated)
})

test('安装包在同版本替换 Markdown 导出模块时更新握手摘要', async t => {
  const { profile } = await fixture(t)
  const protocol = join(profile.dir, 'src/host/acp/service-protocol.mjs')
  await cp('src/host/acp/service-protocol.mjs', protocol)
  await cp('package.json', join(profile.dir, 'package.json'))
  await mkdir(join(profile.dir, 'dist'))
  const file = join(profile.dir, 'dist/session-markdown.mjs')
  await writeFile(file, 'export const revision = 1')
  const { serviceBuild } = await import(pathToFileURL(protocol))
  const previous = await serviceBuild()
  await writeFile(file, 'export const revision = 2')
  assert.notEqual(await serviceBuild(), previous)
})

test('只有旧服务安全空闲时才换代，服务意外退出后不重放写入', options, async t => {
  const f = await fixture(t)
  const old = await connectAcpService(f.profile, true, t.signal)
  const first = await f.pid()
  const result = await serviceCall(old, '/hello', { identity, protocol, build: 'next' }, t.signal)
  assert.equal(result.retiring, true)
  old.destroy()
  const host = await f.open()
  assert.notEqual(await f.pid(), first)
  await host.json('sessions', { agentId })
  await host.action(prompt(sessionId, 'uncertain', 'approval'))
  const watch = await host.watch(sessionId)
  await watch(state => state.permissions.length)
  const agent = (await f.messages()).find(row => row.method === 'spawn')
  const service = await f.pid()
  process.kill(service, 'SIGKILL')
  await assertProcessExited(service)
  await assertProcessExited(agent.pid, 5000)
  const next = await f.open()
  await next.json('sessions', { agentId })
  const history = await (await next.watch(sessionId))(state => state.status === 'idle')
  assert.ok(history.log.every(row => row.replay))
  assert.deepEqual(history.permissions, [])
  await assert.rejects(next.schedule.send(id, 'approval', { messageId: 'uncertain' }, true, assert.fail), /尚未确认/)
  assert.equal((await f.messages()).filter(row => row.method === 'prompt').length, 1)
})

test('重连后停止一条原生会话，不撤销同连接上另一条会话的审批', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  await host.json('sessions', { agentId })
  await host.action({ action: 'new', cwd, defaults: { thinking: 'high' } })
  const other = 'new-native'
  await host.action(prompt(sessionId, 'first', 'approval'))
  await host.action(prompt(other, 'second', 'approval'))
  const pending = state => state.permissions.length
  await (await host.watch(sessionId))(pending)
  const before = await (await host.watch(other))(pending)
  host.close()
  const next = await f.open()
  const observe = await next.watch(other)
  await next.action({ action: 'cancel', sessionId })
  const stopped = await (await next.watch(sessionId))(finished(1))
  assert.equal(stopped.log.at(-1).stopReason, 'cancelled')
  assert.deepEqual((await observe(() => true)).permissions, before.permissions)
  await next.action({ action: 'permission', sessionId: other, requestId: before.permissions[0].requestId, optionId: 'allow-native' })
  assert.equal((await observe(finished(1))).log.at(-1).stopReason, 'end_turn')
  const events = await f.messages()
  assert.deepEqual(events.filter(row => row.method === 'cancel'), [{ method: 'cancel', sessionId }])
  assert.deepEqual(events.filter(row => row.method === 'config').map(row => row.value), ['high'])
})

test('未完成计划持久化就断开插件时不能发送，也不能卡住其他请求', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  const pid = await f.pid()
  const save = async () => {
    host.close()
    throw new Error('save interrupted')
  }
  await assert.rejects(host.schedule.send(id, 'unsaved', { messageId: 'unsaved' }, false, save), /save interrupted/)
  const next = await f.open()
  await next.schedule.validate(id)
  assert.equal(await f.pid(), pid)
  assert.equal((await f.messages()).some(row => row.method === 'prompt'), false)
  next.close()
  await assertProcessExited(pid, 8500)
})

test('跨服务流先传完整快照再传增量，重新订阅不会沿用旧流的基准', options, async t => {
  const f = await fixture(t)
  const host = await f.open()
  await host.json('sessions', { agentId })
  await host.action(prompt(sessionId, 'first', 'a'.repeat(192 * 1024)))
  await (await host.watch(sessionId))(finished(1))
  const subscribe = client => client.watch(sessionId, agentId, undefined, true)
  const read = await subscribe(host)
  const first = await read()
  assert.equal(first.baseRevision, undefined)
  assert.equal(first.log.at(-2).update.content.text.length, 192 * 1024)
  await host.action(prompt(sessionId, 'second', 'approval'))
  const delta = await read()
  assert.equal(delta.baseRevision, first.revision)
  assert.equal(delta.from, first.log.length)
  assert.equal(delta.log[0].requestId, 'second')
  host.close()
  const next = await f.open()
  const fresh = await (await subscribe(next))()
  assert.equal(fresh.baseRevision, undefined)
  assert.deepEqual(fresh.log.slice(0, first.log.length), first.log)
  assert.deepEqual(fresh.acceptedRequestIds, ['first', 'second'])
})

test('agy 重试期间重连同一 ACP 服务，空白成功只结算一次并暂停原待发项', options, async t => {
  const f = await fixture(t, 'antigravity')
  const host = await f.open()
  const { session } = await host.action({ action: 'new', cwd })
  const first = prompt(session.sessionId, 'first', 'retry-then-empty')
  await host.action(first)
  await host.action(prompt(session.sessionId, 'queued', 'queued'))
  const before = await host.watch(session.sessionId)
  await before(snapshot => snapshot.agyProgress?.kind === 'retry')
  host.close()
  const next = await f.open()
  const observe = await next.watch(session.sessionId)
  const resumed = await observe(() => true)
  assert.equal(resumed.agyProgress.reason, 'invalid')
  assert.equal(resumed.status, 'running')
  assert.doesNotMatch(JSON.stringify(resumed.log), /Model produced invalid/)
  await next.action(first)
  await f.gate()
  const complete = await observe(finished(1))
  assert.equal(complete.log.at(-1).errorCode, 'EMPTY_RESPONSE')
  assert.equal(complete.agyProgress, undefined)
  assert.equal(complete.queuePaused, true)
  assert.deepEqual(complete.queue.map(row => row.requestId), ['queued'])
  assert.deepEqual((await f.messages()).filter(row => row.method === 'prompt').map(row => row.text), ['retry-then-empty'])
})
