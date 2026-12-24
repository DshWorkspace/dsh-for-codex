import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { createAntigravityDrafts } from '../src/client/native-acp/antigravity-extension/drafts.js'
import { bindFilePanel, restoreOverview } from '../src/host/acp/antigravity-extension/panel.js'
import { serveAntigravityExtension } from '../src/host/acp/antigravity-extension/proxy.mjs'

const cwd = '/测试'
const blank = { cwd, sessionId: 'web-new-00000000-1111-2222-3333-444444444444' }
const formal = { cwd, sessionId: 'first' }
const turns = (...rows) => rows.map((text, index) => ({ userId: String(index * 3), content: [{ type: 'text', text }] }))

function fixture() {
  const data = new Map()
  const storage = {
    get length() { return data.size },
    key: i => [...data.keys()][i],
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
  return (info = formal, agent = 'agy', profile = 'a') => createAntigravityDrafts(agent, info, profile, storage)
}

test('草稿随工作区和来源恢复，首发交接前后断联都不会拿空历史清掉文本', () => {
  const open = fixture()
  const text = '保持中文\n\n与换行 📝'
  const drafts = open(blank)
  drafts.edit(text)
  assert.equal(open(blank).current.text, text)
  for (const other of [open(), open({ ...blank, cwd: '/other' }), open(blank, 'other'), open(blank, 'agy', 'b')]) {
    assert.equal(other.current, undefined)
  }
  drafts.submit(text + '!')
  assert.equal(open(blank).current, undefined)
  assert.equal(open(blank).pending[0].text, text + '!')
  drafts.adopt(formal)
  assert.equal(open(blank).pending.length, 0)
  const back = open()
  back.history([])
  assert.equal(back.pending[0].text, text + '!')
  back.history(turns(text + '!'))
  assert.equal(open().pending.length, 0)
})

test('旧消息不能确认新发送，同文连续发送逐次核对，迟到的历史只释放已送达副本', () => {
  const open = fixture()
  const drafts = open()
  drafts.history(turns('同文'))
  drafts.submit('同文')
  drafts.submit('同文')
  drafts.edit('下一条')
  const back = open()
  back.history(turns('同文'))
  assert.equal(back.pending.length, 2)
  back.history(turns('同文', '同文'))
  assert.equal(open().pending.length, 1)
  const again = open()
  again.history(turns('同文', '同文'))
  assert.equal(again.pending.length, 1)
  again.history(turns('同文', '同文', '同文'))
  assert.equal(open().pending.length, 0)
  assert.equal(open().current.text, '下一条')
  again.edit('')
  assert.equal(open().current, undefined)
})

test('同一会话两个页面并发编辑不互相清除，回填失败后仍能取回和手动丢弃', () => {
  const open = fixture()
  const a = open(), b = open()
  a.history([])
  a.edit('a')
  b.edit('b')
  a.submit('a')
  a.history(turns('a'))
  assert.equal(open().current.text, 'b')
  b.history(turns('a'))
  b.submit('b')
  const back = open()
  back.edit('c')
  assert.equal(back.pending[0].text, 'b')
  back.discard(back.pending[0])
  assert.equal(open().pending.length, 0)
  assert.equal(open().current.text, 'c')
})

test('受管入口只改写嵌入聊天页，限制来源并转发 HTTP 和 WebSocket，关停释放连接', async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(req.headers.origin === base && req.headers.host === new URL(base).host ? 200 : 401)
      return req.pipe(res)
    }
    const html = '<html><head></head><body>agy</body></html>'
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(html), 'Content-Security-Policy': "img-src 'self'" })
    res.end(html)
  })
  const ws = new WebSocketServer({ server: upstream })
  ws.on('connection', (peer, req) => peer.on('message', body => peer.send(req.headers.origin + ':' + body)))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { ws.close(); upstream.close() })
  const base = 'http://127.0.0.1:' + upstream.address().port
  const life = new AbortController()
  t.after(() => life.abort())
  const url = new URL(await serveAntigravityExtension(base + '/#only-fragment', life.signal))
  assert.notEqual(url.origin, base)
  assert.equal(url.hash, '#only-fragment')
  const root = url.origin
  const regular = await fetch(root).then(r => r.text())
  assert.equal(regular, '<html><head></head><body>agy</body></html>')
  const response = await fetch(root + '/c/one?extensionView=true&appName=DSH')
  assert.equal(response.headers.get('content-security-policy'), "img-src 'self'")
  const html = await response.text()
  assert.ok(html.includes('agy') && html.length > regular.length && !html.includes('only-fragment'))
  const panel = await fetch(root + '/_dsh/agy/panel.js')
  assert.equal(panel.status, 200)
  assert.match(panel.headers.get('content-type'), /javascript/)
  const post = origin => fetch(root + '/auth', { method: 'POST', headers: { origin }, body: 'fixture' })
  assert.equal((await post('https://elsewhere.example')).status, 403)
  assert.equal(await (await post(root)).text(), 'fixture')
  const socket = new WebSocket(root.replace('http:', 'ws:'), { origin: root })
  await once(socket, 'open')
  socket.send('hello')
  assert.equal(String((await once(socket, 'message'))[0]), base + ':hello')
  const closed = once(socket, 'close')
  life.abort()
  await closed
  await assert.rejects(fetch(root))
})

test('重装插件后同一常驻 Hub 的新页面读取当前安装的扩展脚本', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'agy-page-'))
  const life = new AbortController()
  t.after(async () => {
    life.abort()
    await rm(dir, { recursive: true, force: true })
  })
  const installed = join(dir, 'installed')
  const source = new URL('../src/host/acp/antigravity-extension/', import.meta.url)
  const scripts = ['page.js', 'panel.js', 'composer.js', 'usage.js']
  async function install(revision) {
    await cp(source, installed, { recursive: true })
    for (const file of scripts) await writeFile(join(installed, file), revision + '/' + file)
  }
  await install('first')
  const proxy = await import(pathToFileURL(join(installed, 'proxy.mjs')))
  const entry = await proxy.serveAntigravityExtension('http://127.0.0.1:1/#fixture', life.signal)
  async function check(revision) {
    for (const file of scripts) {
      const response = await fetch(new URL('/_dsh/agy/' + file, entry))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(await response.text(), revision + '/' + file)
    }
  }
  await check('first')
  await rename(installed, join(dir, 'previous'))
  const missing = await fetch(new URL('/_dsh/agy/panel.js', entry))
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('cache-control'), 'no-store')
  await install('second')
  await check('second')
})

function pageGlobals(t, globals) {
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name])
  }
}

test('独立启动页缺少或收到错误凭据后，同一标签页可重新打开完整链接', async t => {
  const window = new EventTarget()
  window.top = window
  const body = {}
  const requests = []
  const redirected = Promise.withResolvers()
  const location = { pathname: '/_dsh/agy/start', hash: '', replace: redirected.resolve }
  const sessionStorage = new Map()
  pageGlobals(t, {
    window, document: { body }, location,
    history: { replaceState() { location.hash = '' } },
    sessionStorage: { setItem: (key, value) => sessionStorage.set(key, value) },
    async fetch(path, { headers }) {
      const key = headers['X-Agy-Hub']
      requests.push([path, location.hash, key])
      if (key === 'bad') return new Response(null, { status: 403 })
      return Response.json({ url: '/#official', key: 'read-only' })
    },
  })
  await import('../src/agy-hub/page.js')
  assert.match(body.textContent, /缺少凭据/)
  assert.equal(requests.length, 0)
  location.hash = '#bad'
  window.dispatchEvent(new Event('hashchange'))
  await new Promise(setImmediate)
  assert.match(body.textContent, /验证未通过/)
  location.hash = '#good'
  window.dispatchEvent(new Event('hashchange'))
  assert.equal(await redirected.promise, '/#official')
  assert.deepEqual(requests, [[location.pathname, '', 'bad'], [location.pathname, '', 'good']])
  assert.deepEqual([...sessionStorage.values()], ['read-only'])
})

test('agy 在挂载会话前恢复 Overview，显示 iframe 和调整宽度重建配置后仍保留入口', t => {
  const root = {}
  let mounted
  pageGlobals(t, { document: { getElementById: id => id === 'root' && root },
    MutationObserver: class {
      constructor(callback) { this.callback = callback }
      observe(node) { if (node === root) mounted = this.callback }
      disconnect() { mounted = undefined }
    },
  })
  const terminal = { terminalCapabilities: {} }
  const extension = feature => ({ runtimeGating: { host: [{ Value: 'extension' }] }, feature })
  const config = {
    auxPaneComponent: { feature: { overviewPanelMode: 'full', location: 'responsive' },
      important: [extension({ overviewPanelMode: null, bottomTerminalPanelEnabled: false })] },
    reviewTab: { feature: { isEnabled: true }, applyFirst: [extension({ isEnabled: false })] },
    openFileFeature: { feature: { isEnabled: true, newTabAction: 'commandPalette' },
      applyFirst: [extension({ isEnabled: false })] },
  }
  const skin = { terminalFeature: { feature: terminal, important: [extension(null)] } }
  // 根视图和会话视图复用布局定义，但各自计算功能值。Files 在展开面板时才首次读取。
  function manager() {
    const getCache = new Map([['windowNavigationFeature', { delegatesToHost: true }]])
    function get(key) {
      if (!getCache.has(key)) {
        const entry = config[key] ?? skin[key]
        const override = (entry.important ?? entry.applyFirst)[0]?.feature
        getCache.set(key, override === null ? null : { ...entry.feature, ...override })
      }
      return getCache.get(key)
    }
    for (const name of ['auxPaneComponent', 'reviewTab', 'terminalFeature']) get(name)
    return { get, getCache, config: { ...config }, skin: { ...skin } }
  }
  const first = manager()
  restoreOverview()
  const provider = { value: first }
  root.firstElementChild = { __reactFiber$test: { return: { memoizedProps: provider } } }
  mounted()
  assert.equal(mounted, undefined)
  for (const view of [first, manager()]) {
    assert.deepEqual(view.get('auxPaneComponent'),
      { location: 'responsive', overviewPanelMode: 'full', bottomTerminalPanelEnabled: false })
    assert.equal(view.get('reviewTab').isEnabled, true)
    assert.deepEqual(view.get('openFileFeature'), { isEnabled: true, newTabAction: 'commandPalette' })
    assert.deepEqual(view.get('terminalFeature'), terminal)
  }

  config.auxPaneComponent.important = [extension({ overviewPanelMode: 'outputs' })]
  config.openFileFeature.applyFirst = [extension({ isEnabled: false })]
  skin.terminalFeature.important = [extension(null)]
  provider.value = manager()
  restoreOverview()
  assert.equal(provider.value.get('auxPaneComponent').overviewPanelMode, 'outputs')
  assert.equal(provider.value.get('openFileFeature').isEnabled, false)
  assert.equal(provider.value.get('terminalFeature'), null)
})

test('Ctrl+Alt+O 只在当前会话有官方按钮时切换 Overview，解绑后停止', t => {
  const doc = new EventTarget()
  let button, clicks = 0, active = true
  doc.querySelector = selector => selector === '[data-testid="toggle-overview-panel"]' && button
  pageGlobals(t, { document: doc })
  const release = bindFilePanel(() => active)
  const press = options => doc.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }),
    { ctrlKey: true, altKey: true, key: 'o' }, options))
  assert.equal(press(), true)
  button = { click() { clicks++ } }
  assert.equal(press({ altKey: false }), true)
  assert.equal(press({ shiftKey: true }), true)
  assert.equal(press(), false)
  active = false
  assert.equal(press(), true)
  release()
  active = true
  assert.equal(press(), true)
  assert.equal(clicks, 1)
})

test('同一 agy 页面按实际路由绑定文件、产物和本轮 Review，解绑保留官方更新', async t => {
  const origin = 'http://localhost:3190'
  const parent = { postMessage() {} }
  const frame = new EventTarget()
  const doc = new EventTarget()
  doc.getElementById = () => null
  const route = { pathname: '/c/first' }
  frame.__TSR_ROUTER__ = { state: { location: route } }
  pageGlobals(t, { window: frame, parent, document: doc,
    location: { search: '?dshParent=' + origin, pathname: route.pathname },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame() {}, cancelAnimationFrame() {},
  })
  await import('../src/host/acp/antigravity-extension/page.js')
  const opened = []
  function bind(path, openFile = true) {
    const port = { close() {}, postMessage: data => opened.push(data) }
    frame.dispatchEvent(Object.assign(new Event('message'), { origin, source: parent, ports: [port],
      data: { type: 'dsh-agy-bind', path, openFile } }))
    return port
  }
  const navigation = { delegatesToHost: true, openFile() {}, openArtifact() {}, addAgentEdit() {}, openDiff() {}, openExternalUrl() {} }
  const initial = { ...navigation }
  const original = { onAuxTabOpen: ({ content }) => content.type === 'backgroundTaskView' }
  const provider = (value, reviewTab) => ({ memoizedProps: { value: {
    getCache: new Map([['windowNavigationFeature', value], ['reviewTab', reviewTab]]),
    get(key) {
      if (key === 'auxTabInterceptor' && !this.getCache.has(key)) this.getCache.set(key, original)
      return this.getCache.get(key)
    },
  } } })
  const review = { isEnabled: false }
  const target = { __reactFiber$test: { return: provider(navigation, review) } }
  const activate = (type = 'click', key) => {
    const event = Object.assign(new Event(type), { key })
    Object.defineProperty(event, 'target', { value: target })
    doc.dispatchEvent(event)
  }
  bind('/c/first')
  route.pathname = '/c/second'
  activate()
  assert.deepEqual(navigation, initial)
  assert.equal(review.isEnabled, false)
  assert.equal(bind('/c/first').onmessage, undefined)
  const port = bind('/c/second')
  activate()
  assert.equal(navigation.openFile, undefined)
  assert.equal(navigation.openArtifact, undefined)
  assert.equal(navigation.addAgentEdit, undefined)
  assert.equal(review.isEnabled, true)
  assert.equal(navigation.openDiff, initial.openDiff)
  assert.equal(navigation.openExternalUrl, initial.openExternalUrl)
  const features = target.__reactFiber$test.return.memoizedProps.value
  const { onAuxTabOpen } = features.get('auxTabInterceptor')
  const file = (fileUri, extra, options) => onAuxTabOpen({ content: { type: 'fileView',
    fileView: { fileUri, cascadeId: 'second', ...extra } }, options })
  const artifact = sourceUri => onAuxTabOpen({ content: { type: 'artifactView',
    artifactView: { artifact: { sourceUri }, cascadeId: 'second' } } })
  assert.equal(file('file:///work/%E4%B8%AD%20%23%25.js#L17%3A2-21%3A4'), true)
  assert.equal(file('file:///C%3A/docs/index.html'), true)
  assert.equal(artifact('file:///brain/second/plan.md'), true)
  assert.equal(onAuxTabOpen({ content: { type: 'backgroundTaskView' } }), true)
  assert.equal(onAuxTabOpen({ content: { type: 'reviewChanges' } }), false)
  assert.equal(file('file:///diff.js', { showDiff: true }), false)
  assert.equal(file('file:///overview.md', {}, { source: 'overview_panel_row' }), false)
  assert.equal(file('file:///other.txt', { cascadeId: 'first' }), false)
  for (const uri of ['file:///work/a.PnG#L1', 'file:///work/a.%6apeg', 'file:///work/a.svg', 'file:///work/a.webp',
    'file:///bad%xx', 'file://remote/path', 'https://example.org/index.html', 'vscode-remote://server/a']) {
    assert.equal(file(uri), false)
    assert.equal(artifact(uri), false)
  }
  const next = { ...initial }
  const enabled = { isEnabled: true }
  target.__reactFiber$test.return.alternate = provider(next, enabled)
  activate('keydown', 'Enter')
  assert.equal(next.openFile, undefined)
  assert.equal(next.openArtifact, undefined)
  assert.equal(next.addAgentEdit, undefined)
  assert.equal(enabled.isEnabled, true)
  const alternate = target.__reactFiber$test.return.alternate.memoizedProps.value
  assert.equal(alternate.get('auxTabInterceptor').onAuxTabOpen({ content: {
    type: 'artifactView', artifactView: { artifact: { sourceUri: 'file:///brain/second/page.html' } },
  } }), true)
  route.pathname = '/c/third'
  assert.equal(file('file:///late.txt'), false)
  assert.deepEqual(opened, [
    { type: 'openFile', path: '/work/中 #%.js', line: 17 },
    { type: 'openFile', path: 'C:/docs/index.html', line: undefined },
    { type: 'openFile', path: '/brain/second/plan.md', line: undefined },
    { type: 'openFile', path: '/brain/second/page.html', line: undefined },
  ])
  const updated = () => {}
  next.openArtifact = updated
  alternate.getCache.set('auxTabInterceptor', updated)
  await port.onmessage({ data: { type: 'release' } })
  activate()
  assert.equal(features.get('auxTabInterceptor'), original)
  assert.equal(alternate.get('auxTabInterceptor'), updated)
  assert.deepEqual(navigation, initial)
  assert.deepEqual(next, { ...initial, openArtifact: updated })
  assert.equal(review.isEnabled, false)
  assert.equal(enabled.isEnabled, true)
  const old = bind('/c/third', false)
  activate()
  assert.equal(navigation.openFile, undefined)
  assert.equal(features.get('auxTabInterceptor'), original)
  await old.onmessage({ data: { type: 'release' } })
})

test('已有输入时不自动拼接，回填冲突不改变新稿，手动恢复收到确认后才移出待核对', () => {
  const open = fixture()
  const drafts = open()
  drafts.history([])
  drafts.submit('第一条')
  drafts.edit('第二条')
  const back = open()
  const writes = []
  const emit = (type, text) => back.receive({ type, text }, value => writes.push(value))
  emit('editor', '第二条')
  assert.deepEqual(writes, [])
  back.request(back.pending[0])
  emit('conflict', '第一条')
  assert.equal(open().pending[0].text, '第一条')
  emit('edit', '第二条已更新')
  assert.deepEqual(open().getSnapshot().review.map(row => row.text), ['第一条'])
  emit('edit', '')
  back.request(back.pending[0])
  assert.equal(open().pending.length, 1)
  emit('restored', '第一条')
  assert.equal(open().pending.length, 0)
  assert.equal(open().current.text, '第一条')
  const reload = open()
  reload.receive({ type: 'editor', text: '' }, value => writes.push(value))
  assert.equal(writes.at(-1), '第一条')
  reload.receive({ type: 'conflict', text: '第一条' })
  assert.equal(reload.getSnapshot().review[0].text, '第一条')
})

test('两个标签页发出相同文本，只有一条回执时不能释放两个副本', () => {
  const open = fixture()
  const a = open(), b = open()
  for (const tab of [a, b]) {
    tab.history([])
    tab.submit('同一句')
  }
  for (const tab of [a, b]) tab.history(turns('同一句'))
  const next = open()
  next.history(turns('同一句'))
  assert.equal(next.pending.length, 1)
  next.history(turns('同一句', '同一句'))
  assert.equal(open().pending.length, 0)
})

test('两页同时从同一份未发稿继续编辑，旧页面手动清空不能删掉新稿', () => {
  const open = fixture()
  open().edit('old')
  const newer = open(), stale = open()
  newer.edit('new')
  stale.edit('')
  assert.equal(open().current.text, 'new')
})

test('无历史基线、历史被改写或只有不匹配的输入时，保留待核对副本', () => {
  const open = fixture()
  const drafts = open()
  drafts.submit('缺失基线')
  drafts.history(turns('缺失基线'))
  drafts.submit('不应命中')
  drafts.history(turns('旧消息', '不应命中').map(row => ({ ...row, userId: 'other' })))
  assert.equal(open().pending.length, 2)
  drafts.history(turns('缺失基线', '其他消息'))
  assert.equal(open().pending.length, 2)
})

test('本地存储禁止写入时提示失败，当前页仍可查看未确认消息', () => {
  const drafts = createAntigravityDrafts('agy', blank, 'profile', {
    length: 0, setItem() { throw new Error('storage denied') },
  })
  drafts.submit('保留我')
  assert.equal(drafts.getSnapshot().failed, true)
  assert.equal(drafts.getSnapshot().review[0].text, '保留我')
})

test('用量通道限于当前轮尾摘要，换页后拒绝迟到、越界和未展示的步骤并按 iframe 定位', async t => {
  const { connectAntigravityExtension } = await import('../src/client/native-acp/antigravity-extension/channel.js')
  const opened = []
  let publish, port
  const frame = { contentWindow: { postMessage(_, origin, [next]) { port = next; t.after(() => next.close()) } },
    getBoundingClientRect: () => ({ left: 300, top: 80, width: 800, height: 600 }) }
  const value = { id: 'first', steps: [0, 3], readings: ['用量 12 tok', '用量 23 tok'], label: '本轮用量',
    selected: 3, open: step => opened.push(step), private: 'excluded' }
  const usage = { getSnapshot: () => value, subscribe(fn) { publish = fn; return () => { publish = undefined } } }
  const bind = connectAntigravityExtension(frame, 'http://localhost:3190', { drafts: fixture()(), usage }, t.signal)
  bind('first')
  assert.deepEqual((await once(port, 'message'))[0], { type: 'usage', label: value.label, steps: [0, 3],
    readings: value.readings, selected: 3 })
  const rect = { left: 20, top: 100, right: 120, bottom: 130 }
  const old = port
  bind('second')
  old.postMessage({ type: 'usage', step: 3, rect })
  assert.deepEqual((await once(port, 'message'))[0], { type: 'usage', label: value.label, steps: [] })
  value.id = 'second'
  value.steps = [7]
  value.readings = ['用量 20 tok']
  value.selected = undefined
  publish()
  assert.deepEqual((await once(port, 'message'))[0].steps, [7])
  const called = Promise.withResolvers()
  value.open = (step, anchor) => { opened.push([step, anchor]) }
  value.dismiss = () => called.resolve()
  for (const bad of [undefined, { ...rect, left: NaN }, { ...rect, top: 700, bottom: 730 }]) {
    port.postMessage({ type: 'usage', step: 7, rect: bad })
  }
  for (const step of [3, '7', 7]) port.postMessage({ type: 'usage', step, rect })
  port.postMessage({ type: 'usage-dismiss' })
  await called.promise
  assert.deepEqual(opened, [[7, { left: 320, top: 180, right: 420, bottom: 210 }]])
})

test('页面端口随会话解绑，旧窗口的编辑、回填和文件导航不影响新会话', async t => {
  const { connectAntigravityExtension } = await import('../src/client/native-acp/antigravity-extension/channel.js')
  const open = fixture()
  const drafts = open()
  const ports = []
  const origin = 'http://localhost:3190'
  const frame = { contentWindow: { postMessage({ path, openFile }, target, [port]) {
    assert.equal(target, origin)
    assert.equal(openFile, true)
    ports.push({ path, port })
    t.after(() => port.close())
  } } }
  const files = []
  const bind = connectAntigravityExtension(frame, origin, { drafts, openFile: (...args) => files.push(args) }, t.signal)
  bind('first')
  const old = ports[0].port
  drafts.edit('draft')
  old.postMessage({ type: 'editor', text: '' })
  assert.deepEqual((await once(old, 'message'))[0], { type: 'restore', text: 'draft' })
  drafts.adopt({ ...formal, sessionId: 'second' })
  bind('second')
  old.postMessage({ type: 'edit', text: 'from the old page' })
  old.postMessage({ type: 'openFile', path: '/old' })
  assert.equal(ports[1].path, '/c/second')
  const { port } = ports[1]
  for (const path of ['file:///file', 'https://example.org/', '//host/path', '../other', undefined, '/x\0y']) {
    port.postMessage({ type: 'openFile', path })
  }
  port.postMessage({ type: 'openFile', path: '/工作区/main.txt', line: 12 })
  port.postMessage({ type: 'openFile', path: 'C:/win.html', line: -1 })
  port.postMessage({ type: 'edit', text: 'second' })
  port.postMessage({ type: 'editor', text: '' })
  assert.deepEqual((await once(port, 'message'))[0], { type: 'restore', text: 'second' })
  assert.equal(drafts.current.text, 'second')
  assert.deepEqual(files, [['/工作区/main.txt', 12], ['C:/win.html', undefined]])
  assert.equal(open().current.text, 'draft')
})

async function composerFixture(t) {
  const { observeComposer } = await import('../src/host/acp/antigravity-extension/composer.js')
  const doc = new EventTarget()
  const field = Object.assign(new EventTarget(), { isConnected: true, matches: () => true,
    contains: el => el === field, closest: () => field, focus() {} })
  const state = text => ({ toJSON: () => ({ root: { type: 'root', children: [{ type: 'paragraph',
    children: text ? [{ type: 'text', text }] : [] }] } }) })
  let editorState = state(''), changed
  field.__lexicalEditor = {
    registerUpdateListener(fn) { changed = fn; return () => { changed = undefined } },
    getEditorState: () => editorState, isComposing: () => false,
  }
  doc.querySelectorAll = () => [field]
  const globals = { document: doc, MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => setImmediate(fn), cancelAnimationFrame: clearImmediate }
  let composer
  t.after(() => composer?.close())
  pageGlobals(t, globals)
  const messages = []
  let active = true
  composer = observeComposer(() => active, (type, text) => messages.push([type, text]))
  await new Promise(resolve => setImmediate(resolve))
  const update = (text, ...tags) => {
    editorState = state(text)
    changed({ editorState, tags: new Set(tags), dirtyElements: new Set(['root']), dirtyLeaves: new Set() })
  }
  return { composer, doc, field, messages, update, deactivate() { active = false } }
}

test('主输入框保留中文及换行，忽略输入法确认、其他编辑器及换页清空，点击和快捷键提交均不丢稿', async t => {
  const { doc, field, messages, update, deactivate } = await composerFixture(t)
  const key = (target, changes = {}) => {
    const event = Object.assign(new Event('keydown'), { key: 'Enter', ...changes })
    Object.defineProperty(event, 'target', { value: target })
    doc.dispatchEvent(event)
  }
  update('一\n二')
  key(field, { isComposing: true })
  key({})
  key(field, { shiftKey: true })
  assert.deepEqual(messages, [['editor', ''], ['edit', '一\n二']])
  key(field)
  update('')
  update('三')
  const click = new Event('click')
  Object.defineProperty(click, 'target', { value: { closest: () => field } })
  doc.dispatchEvent(click)
  update('')
  update('四')
  update('', 'input-draft-sync')
  update('手动清空')
  key(field, { key: 'Backspace' })
  update('')
  update('回车换行')
  key(field)
  update('回车\n换行')
  deactivate()
  update('其他会话')
  assert.deepEqual(messages.slice(2), [['submit', '一\n二'], ['edit', '三'], ['submit', '三'], ['edit', '四'], ['edit', '手动清空'], ['edit', ''],
    ['edit', '回车换行'], ['submit', '回车换行'], ['continued', '回车换行'], ['edit', '回车\n换行']])
})

test('草稿回填使用粘贴事件实际提供的剪贴数据，已有输入时不覆盖', async t => {
  class DataTransfer {
    values = new Map()
    setData(type, text) { this.values.set(type, text) }
    getData(type) { return this.values.get(type) ?? '' }
  }
  // Firefox 创建自己的 clipboardData，忽略传给构造函数的 DataTransfer。
  class ClipboardEvent extends Event {
    clipboardData = new DataTransfer()
  }
  pageGlobals(t, { DataTransfer, ClipboardEvent })
  const { composer, field, update, messages } = await composerFixture(t)
  const pasted = []
  field.addEventListener('paste', event => {
    const text = event.clipboardData.getData('text/plain')
    pasted.push(text)
    update(text)
  })
  assert.equal(await composer.restore('第一行\n第二行'), true)
  assert.equal(await composer.restore('另一条草稿'), false)
  assert.deepEqual(pasted, ['第一行\n第二行'])
  assert.deepEqual(messages, [['editor', '']])
})
