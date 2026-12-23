import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { hubArguments } from '../src/agy-hub/cli.mjs'
import { serveStandalone } from '../src/agy-hub/entry.mjs'
import { readSidebar, metadataPath } from '../src/agy-hub/summaries.mjs'
import { antigravityDirectories } from '../src/host/acp/antigravity-directory.mjs'
import { localPort } from '../src/host/acp/antigravity-extension/launch.mjs'

test('agy-hub 只接管入口端口和目录别名，代理与 agy 使用同一目录', () => {
  const root = join(process.cwd(), '中文 目录')
  const { port, args } = hubArguments(['--gemini-dir=' + root, '--hub-port', '5566', '--add-dir', 'a b',
    '--app-data-dir', 'other', '--', '--hub-port=80'])
  assert.equal(port, 5566)
  assert.deepEqual(args, ['--gemini_dir=' + root, '--add-dir', 'a b', '--app_data_dir', 'other', '--', '--hub-port=80'])
  assert.equal(antigravityDirectories(args, {}).home, join(root, 'other'))
  assert.equal(antigravityDirectories(['--gemini_dir=relative'], {}), undefined)
  assert.equal(hubArguments([]).port, 4400)
  assert.equal(hubArguments(['--hub-port=0']).port, 4400)
  for (const arg of ['--hub-port', '--hub-port=65536', '--hub-port=-2', '--hub-port=']) {
    assert.throws(() => hubArguments([arg]), /端口/)
  }
})

const app = 'test-cli'
// agy 1.6.1 的目录样本只保留可见性所需字段。17 为轨迹元数据，22 为 CASCADE 类型。
const main = '8a0100b00104'
function database(path) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT DEFAULT '短预览',
    parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0,
    workspace_uris TEXT DEFAULT '["file:///first","file:///second"]',
    status TEXT DEFAULT '', not_fully_idle INTEGER DEFAULT 0, killed INTEGER DEFAULT 0,
    last_modified_time TEXT DEFAULT '2026-12-22 01:00:00+00:00',
    project_id TEXT DEFAULT 'p', app_data_dir TEXT DEFAULT 'test-cli', step_count INTEGER DEFAULT 2,
    raw_summary BLOB DEFAULT X'${main}')`)
  return db
}

async function fixture(t) {
  const parent = join(process.cwd(), '.runtime')
  await mkdir(parent, { recursive: true })
  const home = await mkdtemp(join(parent, 'agy-hub-'))
  const file = join(home, 'conversation_summaries.db')
  const db = database(file)
  t.after(async () => {
    if (db.isOpen) db.close()
    await rm(home, { recursive: true, force: true })
  })
  return { home, app, db, file }
}

test('只同步可见本地主会话，保留项目和工作区，屏蔽原始摘要', async t => {
  const f = await fixture(t)
  const insert = f.db.prepare('INSERT INTO conversation_summaries (conversation_id,raw_summary) VALUES (?,?)')
  const rows = {
    visible: main, archived: main + '7a022001', hidden: '8a010462021801b00104', child: '8a01032a0161b00104',
    battle: '8a0103800101b00104', subagent: '8a01024200b00104', side: '8a0100b00116',
    cloud: main + 'd80101', agent: main + 'a00113', corrupt: 'ff', internal: main, other: main,
    empty: main, nested: main, pending: main, missing: '',
  }
  for (const [id, bytes] of Object.entries(rows)) insert.run(id, Buffer.from(bytes, 'hex'))
  f.db.exec(`UPDATE conversation_summaries SET parent_conversation_id='visible' WHERE conversation_id='nested';
    UPDATE conversation_summaries SET app_data_dir='another' WHERE conversation_id='other';
    UPDATE conversation_summaries SET step_count=0 WHERE conversation_id='empty';
    UPDATE conversation_summaries SET not_fully_idle=1,title='等待中' WHERE conversation_id='pending'`)
  await mkdir(join(f.home, 'cache'))
  await writeFile(metadataPath(f.home), JSON.stringify({ conversations: { internal: { is_internal: true } } }))
  const result = readSidebar(f)
  assert.deepEqual([...result.keys()], ['visible', 'pending'])
  assert.equal(result.get('visible').title, '短预览')
  assert.equal(result.get('pending').running, true)
  assert.equal(result.get('pending').project, 'p')
  assert.deepEqual(result.get('visible').workspaces, ['file:///first', 'file:///second'])
  assert.equal(Object.values(result.get('visible')).some(ArrayBuffer.isView), false)
})

test('独立入口先绑定端口，只给持有启动片段的页面交付官方地址和本进程订阅', async t => {
  const requests = []
  const upstream = createServer((req, res) => {
    requests.push([req.url, req.headers['x-agy-hub']])
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self'" })
    res.end('<html><head></head><body>Hub</body></html>')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const life = new AbortController()
  t.after(() => { life.abort(); upstream.close() })
  const base = 'http://127.0.0.1:' + upstream.address().port
  let starts = 0
  const launch = async () => { starts++; return base + '/?p=x#native' }
  const serve = port => serveStandalone(launch, port, {}, '', life.signal, assert.fail)
  await assert.rejects(serve(upstream.address().port), { code: 'EADDRINUSE' })
  assert.equal(starts, 0)
  const port = await localPort()
  const [address] = await serve(port)
  const url = new URL(address)
  const { origin } = url
  assert.equal(url.port, String(port))
  assert.equal(starts, 1)
  const start = url.pathname
  const directory = '/_dsh/agy/directory'
  const post = (path, key, source = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: source, 'x-agy-hub': key },
  })
  const key = url.hash.slice(1)
  const bootstrap = await fetch(origin + start)
  assert.equal(bootstrap.headers.get('cache-control'), 'no-store')
  // Firefox 会在 no-referrer 页面的同源 POST 中发送 Origin: null。
  assert.equal(bootstrap.headers.get('referrer-policy'), 'same-origin')
  const body = await bootstrap.text()
  assert.ok(!body.includes(key) && !body.includes('native'))
  assert.equal((await post(start, 'invalid')).status, 403)
  assert.equal((await post(start, key, 'null')).status, 403)
  assert.equal((await post(start, key, 'https://example.org')).status, 403)
  const data = await (await post(start, key)).json()
  assert.equal(data.url, origin + '/?p=x#native')
  assert.ok(data.key && key !== data.key)
  assert.equal((await post(start, data.key)).status, 403)
  assert.equal((await fetch(origin + directory)).status, 403)
  assert.equal((await post(directory, key)).status, 403)
  assert.equal((await post(directory, data.key, 'null')).status, 403)
  assert.equal((await post('/upstream', data.key)).status, 403)
  assert.deepEqual(requests, [])
  for (const path of ['/', '/c/a?project=p', '/settings']) {
    const page = await fetch(origin + path)
    assert.equal(page.headers.get('content-security-policy'), "script-src 'self'")
    assert.equal((await page.text()).includes('standalone.js'), path !== '/settings')
  }
  assert.deepEqual(requests, [['/', undefined], ['/c/a?project=p', undefined], ['/settings', undefined]])
  const newEntry = new URL((await serve(0))[0])
  assert.equal((await fetch(newEntry.origin + directory, {
    method: 'POST', headers: { origin: newEntry.origin, 'x-agy-hub': data.key },
  })).status, 403)
  life.abort()
  await assert.rejects(fetch(origin))
})

async function lanFixture(t) {
  const f = await fixture(t)
  const original = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = f.home
  t.after(() => {
    if (original === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = original
  })
  await mkdir(join(f.home, 'agy-hub'), { mode: 0o700 })
  const port = await localPort()
  const base = join(f.home, 'agy-hub', String(port))
  const origin = 'http://192.168.10.5:' + port
  await writeFile(base + '.origin', origin + '\n')
  return { f, port, origin, config: base + '.origin', socketPath: base + '.sock' }
}

const linux = { skip: process.platform !== 'linux', timeout: 10000 }
test('独立局域网入口按监听器核对来源，共享官方 Hub、目录流和 WebSocket，退出释放套接字', linux, async t => {
  const { f, port, origin, socketPath } = await lanFixture(t)
  const upstream = createServer((req, res) => res.end(req.headers.host + ' ' + req.headers.origin))
  const ws = new WebSocketServer({ server: upstream })
  ws.on('connection', (peer, req) => peer.on('message', body => peer.send(req.headers.origin + ':' + body)))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const life = new AbortController()
  t.after(() => { life.abort(); ws.close(); upstream.close() })
  const hub = 'http://localhost:' + upstream.address().port
  const path = '/c/test?project=p#t=official'
  const launch = t.mock.fn(() => hub + path)
  const [local, lan] = (await serveStandalone(launch, port, f, '', life.signal, assert.fail)).map(url => new URL(url))
  assert.equal(launch.mock.callCount(), 1)
  assert.equal(local.origin, 'http://localhost:' + port)
  assert.equal(lan.origin, origin)
  assert.equal(lan.pathname, local.pathname)
  function send(path, key, headers = {}, tcp = false) {
    const target = tcp ? { host: '127.0.0.1', port } : { socketPath }
    const req = request({ ...target, method: 'POST', path, agent: false, headers: {
      host: lan.host, origin, ...(key && { 'x-agy-hub': key }), ...headers,
    } })
    req.end()
    return once(req, 'response').then(([res]) => new Response(res, { status: res.statusCode }))
  }
  const key = lan.hash.slice(1)
  const start = lan.pathname
  for (const headers of [{ origin: local.origin }, { host: local.host, origin: local.origin }, { origin: 'null' }]) {
    assert.equal((await send(start, key, headers)).status, 403)
  }
  assert.equal((await send(start, key, {}, true)).status, 403)
  assert.equal((await send(start)).status, 403)
  assert.equal((await send(start, 'invalid')).status, 403)
  const data = await (await send(start, key, { 'x-forwarded-host': 'example.org' })).json()
  assert.equal(data.url, origin + path)
  const here = await (await send(start, local.hash.slice(1), { host: local.host, origin: local.origin }, true)).json()
  assert.equal(here.url, local.origin + path)
  assert.equal(await (await send('/auth')).text(), new URL(hub).host + ' ' + hub)
  const directory = '/_dsh/agy/directory'
  assert.equal((await send(directory)).status, 403)
  assert.equal((await send(directory, key)).status, 403)
  const stream = (await send(directory, data.key)).body.pipeThrough(new TextDecoderStream()).getReader()
  assert.deepEqual(JSON.parse((await stream.read()).value), { snapshot: [] })
  f.db.exec("INSERT INTO conversation_summaries(conversation_id) VALUES ('shared')")
  assert.equal(JSON.parse((await stream.read()).value).updates[0].id, 'shared')
  await stream.cancel()
  const socket = source => new WebSocket('ws+unix://' + socketPath + ':/chat', {
    origin: source, headers: { host: lan.host },
  })
  await assert.rejects(once(socket(local.origin), 'open'))
  const peer = socket(origin)
  await once(peer, 'open')
  peer.send('hello')
  assert.equal(String((await once(peer, 'message'))[0]), hub + ':hello')
  const closed = once(peer, 'close')
  life.abort()
  await closed
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' })
})

test('局域网配置按端口生效，配置错误与路径占用仅告警，重启可清理遗留套接字', linux, async t => {
  const { port, origin, config, socketPath } = await lanFixture(t)
  const warn = t.mock.fn()
  async function run(number = port) {
    const life = new AbortController()
    try {
      const urls = await serveStandalone(() => 'http://localhost:1234/#hub', number, null, '', life.signal, warn)
      assert.equal((await fetch(urls[0])).status, 200)
      return urls.length
    } finally {
      life.abort()
    }
  }
  assert.equal(await run(await localPort()), 1)
  assert.equal(warn.mock.callCount(), 0)
  await writeFile(config, origin + '/untrusted#secret')
  assert.equal(await run(), 1)
  assert.equal(warn.mock.callCount(), 1)
  assert.ok(!warn.mock.calls[0].arguments[0].includes('secret'))
  await writeFile(config, origin)
  await writeFile(socketPath, 'keep')
  assert.equal(await run(), 1)
  assert.equal(await readFile(socketPath, 'utf8'), 'keep')
  await rename(socketPath, socketPath + '.saved')
  const busy = createServer((req, res) => res.end('busy'))
  busy.listen(socketPath)
  await once(busy, 'listening')
  try {
    assert.equal(await run(), 1)
    assert.ok((await lstat(socketPath)).isSocket())
  } finally {
    busy.close()
  }
  assert.equal(warn.mock.callCount(), 3)
  // 模拟进程未调用 close 就退出，文件仍在，但没有监听者。
  execFileSync(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => process.exit())', socketPath])
  assert.ok((await lstat(socketPath)).isSocket())
  assert.equal(await run(), 2)
  assert.equal(warn.mock.callCount(), 3)
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' })
})

test('独立目录从空库开始，合并 WAL、改名和归档，换库失败不清空，重连取得完整快照', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  f.db.exec('PRAGMA journal_mode=WAL')
  const life = new AbortController()
  const warned = Promise.withResolvers()
  t.after(() => life.abort())
  const [address] = await serveStandalone(() => 'http://127.0.0.1:4400/#hub', 0, f, '', life.signal, warned.resolve)
  const url = new URL(address)
  const post = (path, key) => fetch(url.origin + path, {
    method: 'POST', headers: { origin: url.origin, 'x-agy-hub': key }, signal: life.signal,
  })
  const { key } = await (await post(url.pathname, url.hash.slice(1))).json()
  async function open() {
    const response = await post('/_dsh/agy/directory', key)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    return async () => {
      while (!buffer.includes('\n')) {
        const { done, value } = await reader.read()
        assert.ok(!done)
        buffer += value
      }
      const index = buffer.indexOf('\n')
      const value = JSON.parse(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      return value
    }
  }
  const next = await open()
  assert.deepEqual(await next(), { snapshot: [] })
  f.db.exec("INSERT INTO conversation_summaries(conversation_id) VALUES ('first')")
  const added = await next()
  assert.deepEqual(added.updates.map(row => row.id), ['first'])
  const tab = await open()
  assert.deepEqual((await tab()).snapshot, added.updates)
  f.db.exec("UPDATE conversation_summaries SET title='新标题'")
  const changed = await next()
  assert.equal(changed.updates[0].title, '新标题')
  assert.deepEqual(await tab(), changed)
  f.db.close()
  await rename(f.file, f.file + '.old')
  await warned.promise
  const third = await open()
  assert.deepEqual((await third()).snapshot, changed.updates)
  const replacement = database(f.file)
  replacement.exec("INSERT INTO conversation_summaries(conversation_id) VALUES ('another')")
  replacement.close()
  const replaced = await next()
  assert.deepEqual(replaced.deletes, ['first'])
  assert.equal(replaced.updates[0].id, 'another')
  using db = new DatabaseSync(f.file)
  db.prepare('UPDATE conversation_summaries SET raw_summary=?').run(Buffer.from(main + '7a022001', 'hex'))
  assert.deepEqual(await next(), { updates: [], deletes: ['another'] })
  life.abort()
})
