import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { installCodexFileScope } from '../src/client/native-dsh/dual-workspace-files.js'
import { installSidebarTerminals } from '../src/client/native-dsh/sidebar-terminal.js'
import { decodeTerminalScope } from '../src/shared/sidebar-terminals.js'

const sessionId = 'shared-session'
const draftId = 'web-new-11111111-2222-4333-8444-555555555555'
const displayId = `codex:${sessionId}`
const displayDraft = `codex:${draftId}`
const cwd = '/workspace/Codex draft'
const worktree = { kind: 'new', id: '11111111-2222-4333-8444-555555555556', baseRef: 'refs/heads/main' }
const sessions = {
  list: { getSnapshot: () => ({ byId: { [draftId]: { cwd: '/workspace/DSH draft' }, [displayDraft]: { cwd } } }) },
  binding: id => id === displayDraft ? { session: { worktreeDraft: { getSnapshot: () => worktree } } } : undefined,
}

test('共存文件查询保留 DSH 的原身份，Codex 草稿用自己的目录', () => {
  const signal = new AbortController().signal
  const names = ['read', 'readBytes', 'stat', 'list', 'search', 'changes']
  const calls = []
  const files = Object.fromEntries(names.map(name => [name, function (...args) {
    assert.equal(this, files)
    calls.push([name, ...args])
  }]))
  const original = files.list
  let dispose
  installCodexFileScope({ inject(_keys, apply) {
    apply({ remote: { workspaceFiles: files }, sessions, effect: install => { dispose = install() } })
  } }, true, true)

  for (const method of names) {
    for (const id of [sessionId, displayId, draftId, displayDraft]) files[method](id, '.', signal)
  }
  assert.deepEqual(calls, names.flatMap(name => [
    [name, sessionId, '.', signal], [name, displayId, '.', signal],
    [name, draftId, '.', signal], [name, `${displayDraft}:${cwd}`, '.', signal],
  ]))
  dispose()
  assert.equal(files.list, original)
})

test('新版文件协议按声明封装外部路径，保留原生执行主机及 Host 的越权检查', t => {
  const files = { list: (...args) => args }
  const typert = { remotes: { get: () => ({ parameters: [{}, { wire: 'location' }] }) } }
  installCodexFileScope({ inject(_keys, apply) {
    apply({ remote: { workspaceFiles: files }, sessions, typert, effect: install => t.after(install()) })
  } }, true, true)
  const location = { path: '/repo', hostId: 'ssh' }
  assert.deepEqual(files.list(displayDraft, cwd, t.signal), [[displayDraft, cwd].join(':'), { path: cwd }, t.signal])
  assert.deepEqual(files.list(sessionId, location, t.signal), [sessionId, location, t.signal])
  assert.deepEqual(files.list(displayId, location, t.signal), [displayId, location, t.signal])
})

function terminalFixture(t, services = {}) {
  const mounted = Promise.withResolvers()
  const calls = []
  const methods = ['create', 'environment', 'watch', 'close']
  const source = name => Object.fromEntries(methods.map(method => [method, function (...args) {
    assert.equal(this, name === 'dsh' ? native : codex)
    calls.push([name, method, ...args])
    return name
  }]))
  const native = source('dsh')
  const codex = source('codex')
  const originalClose = native.close
  let ready
  let dispose
  const move = installSidebarTerminals({
    inject(_keys, apply) {
      ready = apply({
        remote: { terminal: native, $mount: () => mounted.promise },
        typert: { remotes: { list: () => methods.map(method => ({
          namespace: 'terminal', method, parameters: [{ wire: 'sessionId', lookup: 'agent' }],
        })) } },
        get: key => key === 'sessions' ? sessions : codex,
        effect: install => { dispose = install() },
        inject(keys, install) {
          assert.deepEqual(keys, ['webTerminals'])
          install({ webTerminals: { retryClose: id => native.close(displayId, id) } })
        },
      })
    },
    get: key => key === 'sessions' ? sessions : services[key],
    slots: { entriesOfSlot: () => services.store ? [{ store: services.store }] : [] },
  }, true)
  async function finishMount() {
    mounted.resolve(() => {})
    await ready
  }
  t.after(async () => {
    await dispose?.()
    assert.equal(native.close, originalClose)
  })
  return { native, calls, finishMount, move }
}

test('共存终端在挂载前后按发起会话转发关闭、监听与启动', async t => {
  const { native, calls, finishMount } = terminalFixture(t)
  const dshClose = native.close(sessionId, 'pty')
  const codexClose = native.close(displayId, 'pty')
  const beforeMount = [...calls]
  await finishMount()
  assert.deepEqual(await Promise.all([dshClose, codexClose]), ['dsh', 'codex'])
  assert.deepEqual(beforeMount, [['dsh', 'close', sessionId, 'pty']])
  assert.deepEqual(calls.splice(0), [['dsh', 'close', sessionId, 'pty'], ['codex', 'close', sessionId, 'pty']])

  const signal = new AbortController().signal
  native.watch(sessionId, signal)
  native.watch(displayId, signal)
  native.environment(draftId)
  native.create(displayDraft, { id: 'codex-pty' })
  assert.deepEqual(calls.slice(0, 3), [
    ['dsh', 'watch', sessionId, signal], ['codex', 'watch', sessionId, signal], ['dsh', 'environment', draftId],
  ])
  const [target, method, address, request] = calls[3]
  assert.deepEqual([target, method, request], ['codex', 'create', { id: 'codex-pty' }])
  assert.deepEqual(decodeTerminalScope(address), { id: draftId, cwd, worktree })
})

test('混排页先装关闭路由再补发持久化原生终端请求', async t => {
  const key = '__DSH_RESUME_TERMINAL_CLOSES__'
  const resume = globalThis[key]
  globalThis[key] = () => ['pending-pty']
  t.after(() => {
    if (resume === undefined) delete globalThis[key]
    else globalThis[key] = resume
  })
  const { calls, finishMount } = terminalFixture(t)
  assert.deepEqual(calls, [])
  await finishMount()
  assert.deepEqual(calls, [['codex', 'close', sessionId, 'pending-pty']])
})

test('共存草稿首发把标签交接到 Codex 展示会话，同时按原生草稿启动终端', async t => {
  const changes = []
  const originalTab = { id: 'codex-draft-tab', kind: 'terminal', contentId: 'codex-draft-content' }
  const originalDSHTab = { id: 'dsh-draft-tab', kind: 'terminal', contentId: 'dsh-draft-content' }
  const tabs = new Map([[draftId, [originalDSHTab]], [displayDraft, [originalTab]]])
  const sidebarRight = {
    tabsIn: id => tabs.get(id) ?? [],
    tabDomain: { occurrence: () => ({ navigation: { getSnapshot: () => ({ params: { shellPath: '/bin/sh' } }) } }) },
    openTabIn(id, kind, { params }) {
      changes.push(['open', id, params.terminalId])
      tabs.set(id, [{ id: 'thread-tab', kind, contentId: 'thread-content' }])
    },
  }
  const webTerminals = {
    boundTerminal: () => undefined,
    bind: (...args) => changes.push(['bind', ...args]),
    view(id, tabId) {
      let info
      return {
        state: { getSnapshot: () => ({ info }) },
        refresh() {
          fixture.native.create(id, { id: 'same-pty' })
          info = { id: 'same-pty' }
        },
        dispose: () => changes.push(['dispose', id, tabId]),
      }
    },
  }
  const store = {
    create(id) {
      changes.push(['store', id])
      return { actions: { closeTab(session, tabId) {
        changes.push(['detach', session, tabId])
        tabs.set(session, tabs.get(session).filter(tab => tab.id !== tabId))
      } } }
    },
  }
  const fixture = terminalFixture(t, { sidebarRight, webTerminals, store })
  await fixture.finishMount()
  await fixture.move(draftId, { id: sessionId, cwd: '/new-worktree' })

  assert.deepEqual(tabs.get(draftId), [originalDSHTab])
  assert.equal(tabs.has(sessionId), false)
  assert.deepEqual(changes, [
    ['store', displayDraft], ['store', displayId], ['open', displayId, 'same-pty'], ['bind', displayId, 'thread-content', 'same-pty'],
    ['detach', displayDraft, 'codex-draft-tab'], ['dispose', displayDraft, 'codex-draft-tab'],
  ])
  const [target, method, address, request] = fixture.calls[0]
  assert.deepEqual([target, method, request], ['codex', 'create', { id: 'same-pty' }])
  assert.deepEqual(decodeTerminalScope(address), { id: draftId, cwd, worktree })
})

async function loadUploadRuntime() {
  const { outputFiles } = await build({
    stdin: { contents: `export * from './src/client/native-dsh/file-upload.js';
      export { Context } from '@deepseek-ai/cordis';
      export { FileUploadRuntime } from '@deepseek-ai/dsh-client-file-upload/src/client/runtime.ts';`,
      resolveDir: process.cwd() },
    bundle: true, format: 'esm', platform: 'node', write: false,
  })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}

test('共存上传由发起会话选择传输，只有 Codex 字节转换为 Blob', async t => {
  const { Context, FileUploadRuntime, installAggregateCodexFileUpload } = await loadUploadRuntime()
  const posts = []
  const fallback = []
  const previous = globalThis.__DSH_FILE_UPLOAD__
  globalThis.__DSH_FILE_UPLOAD__ = { async fetch(path, init) {
    const url = new URL(path, 'http://localhost')
    const type = url.searchParams.get('mediaType')
    const name = url.searchParams.get('name')
    posts.push([url.pathname, url.searchParams.get('sessionId'), name, type, init.body, init.signal])
    return Response.json({ ok: true, value: { receiptId: 'receipt', ...(type
      ? { image: { attachmentId: 'attachment', name, mediaType: type, width: 1, height: 1, bytes: 3 } }
      : { file: { attachmentId: 'attachment', name, bytes: 3 } }) } })
  } }
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    globalThis.__DSH_FILE_UPLOAD__ = previous
  })
  ctx.provide('remote', { fileUploads: { upload(...args) {
    fallback.push(args)
    return Promise.resolve({ ok: true, value: { receiptId: 'native' } })
  } } })
  await ctx.plugin(FileUploadRuntime)
  await installAggregateCodexFileUpload(ctx)
  const file = new Blob(['abc'])
  const bytes = new Uint8Array([97, 98, 99])
  const signal = new AbortController().signal
  const result = await Promise.all([
    ctx.fileUpload.upload(sessionId, bytes, 'DSH bytes.txt', signal),
    ctx.fileUpload.upload(displayId, bytes, 'Codex bytes.txt', signal),
    ctx.fileUpload.upload(sessionId, file, 'DSH file.txt', signal),
    ctx.fileUpload.uploadImage(displayId, file, 'image/png', 'Codex image.png', signal),
    ctx.fileUpload.uploadImage(sessionId, file, 'image/png', 'DSH image.png', signal),
  ])

  assert.ok(result.every(upload => upload.ok))
  assert.deepEqual(fallback, [[sessionId, { data: 'YWJj', name: 'DSH bytes.txt' }, signal]])
  assert.deepEqual(posts.map(post => post.slice(0, 4)), [
    ['/api/codex/file-upload', sessionId, 'Codex bytes.txt', null],
    ['/api/session/uploadFileBinary', sessionId, 'DSH file.txt', null],
    ['/api/codex/file-upload', sessionId, 'Codex image.png', 'image/png'],
    ['/api/session/uploadFileBinary', sessionId, 'DSH image.png', 'image/png'],
  ])
  assert.ok(posts[0][4] instanceof Blob)
  assert.equal(await posts[0][4].text(), 'abc')
  assert.ok(posts.every(post => post[5] === signal))
})

test('独立和聚合 ACP 以完整来源身份读取文件、预览字节并挂接终端，停用中的来源不会落到 Codex', async t => {
  const previous = globalThis.__DSH_CODEX_WEB_MODE__
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = previous })
  for (const standalone of [true, false]) {
    globalThis.__DSH_CODEX_WEB_MODE__ = { standalone, acpAgents: [{ id: 'first' }], drainingAcpAgents: [{ id: 'second' }] }
    const nativeId = 'same:session'
    const { native, calls, finishMount } = terminalFixture(t)
    const files = { list: (...args) => args, readBytes: (...args) => args }
    installCodexFileScope({ inject(_keys, apply) {
      apply({ remote: { workspaceFiles: files }, sessions, effect: install => t.after(install()) })
    } }, !standalone, true)
    const pendingClose = native.close('second:' + nativeId, 'terminal-id')
    await finishMount()
    await pendingClose
    for (const source of ['first', 'second']) {
      const id = source + ':' + nativeId
      assert.deepEqual(files.list(id, 'src'), ['acp:' + id, 'src'])
      assert.deepEqual(files.readBytes(id, 'src/main.txt'), ['acp:' + id, 'src/main.txt'])
      native.watch(id)
      native.create(id, { id: 'shell' })
    }
    assert.deepEqual(calls.map(([, method, id]) => [method, id]), [
      ['close', 'acp:second:same:session'],
      ['watch', 'acp:first:same:session'], ['create', 'acp:first:same:session'],
      ['watch', 'acp:second:same:session'], ['create', 'acp:second:same:session'],
    ])
  }
})

test('ACP 原生上传传输保留文件字节与来源，图片添加和草稿切换均走内嵌提交', async t => {
  const { Context, FileUploadRuntime, installAggregateCodexFileUpload, installDraftFiles } = await loadUploadRuntime()
  const ctx = new Context()
  const mode = globalThis.__DSH_CODEX_WEB_MODE__
  const upload = globalThis.__DSH_FILE_UPLOAD__
  t.after(async () => {
    await ctx.fiber.dispose()
    globalThis.__DSH_CODEX_WEB_MODE__ = mode
    globalThis.__DSH_FILE_UPLOAD__ = upload
  })
  globalThis.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: 'first' }] }
  globalThis.__DSH_FILE_UPLOAD__ = { async fetch(path, init) {
    const url = new URL(path, 'http://localhost')
    assert.equal(url.pathname, '/api/acp/file-upload')
    assert.deepEqual(Object.fromEntries(url.searchParams), { agentId: 'first', sessionId: 'same:1', name: 'sample.txt' })
    assert.equal(await init.body.text(), 'abc')
    return Response.json({ ok: true, value: { receiptId: 'verified', file: { name: 'sample.txt', bytes: 3, attachmentId: 'id' } } })
  } }
  ctx.provide('remote', { fileUploads: { upload() { assert.fail('ACP 不能回退到 DSH 会话上传') } } })
  ctx.provide('sessions', { binding: () => ({}) })
  const receive = (_session, _files, uploadImages) => uploadImages
  ctx.provide('conversation', { createDrafts: receive, rebindDraftFiles: receive })
  await ctx.plugin(FileUploadRuntime)
  await installAggregateCodexFileUpload(ctx)
  const id = 'first:same:1'
  installDraftFiles(ctx, sessionId => sessionId === id)
  const result = await ctx.fileUpload.upload(id, new Uint8Array([97, 98, 99]), 'sample.txt', t.signal)
  assert.equal(result.value.receiptId, 'verified')
  for (const name of ['createDrafts', 'rebindDraftFiles']) {
    assert.equal(ctx.conversation[name](id, [], true), false)
    assert.equal(ctx.conversation[name]('other', [], true), true)
  }
})
