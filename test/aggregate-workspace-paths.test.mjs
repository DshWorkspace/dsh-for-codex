import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { build } from 'esbuild'

const storeModule = 'data:text/javascript,' + encodeURIComponent(`
  export function createSnapshotStore(value) {
    const listeners = new Set()
    return {
      getSnapshot: () => value,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      set(next) { value = next; for (const listener of listeners) listener() },
    }
  }
`)

async function fixture(t) {
  const { outputFiles } = await build({
    entryPoints: ['src/client/native-dsh/aggregate-workspace-paths.js'],
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
    plugins: [{ name: 'dsh-snapshot-store', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({ path: storeModule, external: true }))
    } }],
  })
  const { createAggregateWorkspacePaths, externalWorkspaceDirectories } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'))
  const { createSnapshotStore } = await import(storeModule)
  const workspace = (...paths) => ({ items: paths.map(path => ({ path })) })
  const original = { document: globalThis.document, window: globalThis.window }
  globalThis.document = { baseURI: 'http://host.test/web/' }
  const storage = new Map()
  globalThis.window = { localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } }
  t.after(() => Object.assign(globalThis, original))
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const pending = Promise.withResolvers()
    requests.push({ url: url.href, options, ...pending })
    return pending.promise
  })
  const lifetimes = []
  t.after(() => { for (const lifetime of lifetimes) lifetime.abort() })
  function open(...stores) {
    const lifetime = new AbortController()
    lifetimes.push(lifetime)
    const paths = createAggregateWorkspacePaths(lifetime.signal, stores, 'fixture')
    return { paths, lifetime }
  }
  return { workspace, createSnapshotStore, requests, open, externalWorkspaceDirectories }
}

test('外部项目只读主目录，目录重新可用时解除提示，检查失败时沿用原状态', async t => {
  const { requests, externalWorkspaceDirectories } = await fixture(t)
  const controller = externalWorkspaceDirectories()
  const folders = [{ kind: 'dir', path: '/repo' }]
  assert.deepEqual(controller.environments.getSnapshot(), [])
  await assert.rejects(controller.updateEnvironment('native', folders))
  const check = async response => {
    const task = controller.checkResources(folders)
    requests.at(-1).resolve(response)
    return task
  }
  assert.equal(await check(Response.json({ paths: { '/repo': null } })), true)
  const missing = controller.unavailableDirectories.getSnapshot()
  assert.ok(missing.has('/repo'))
  assert.equal(await check(new Response(null, { status: 503 })), false)
  assert.strictEqual(controller.unavailableDirectories.getSnapshot(), missing)
  assert.equal(await check(Response.json({ paths: { '/repo': '/real' } })), true)
  assert.equal(controller.unavailableDirectories.getSnapshot().size, 0)
})

test('目录变化取消旧的 Host 核对，保留已确认的别名', async t => {
  const { workspace, createSnapshotStore, requests, open } = await fixture(t)
  const base = createSnapshotStore(workspace('/alias', 'relative'))
  const other = createSnapshotStore(workspace('/second'))
  const { paths: aliases, lifetime } = open(base, other)
  const updates = []
  aliases.subscribe(() => updates.push(aliases.getSnapshot()))
  await settle()
  assert.equal(requests[0].url, 'http://host.test/web/api/aggregate/workspace-paths')
  assert.deepEqual(JSON.parse(requests[0].options.body), { paths: ['/alias', '/second'] })
  requests[0].resolve(Response.json({ paths: { '/alias': '/real' } }))
  await settle()
  assert.deepEqual(updates, [{ '/alias': '/real' }])

  other.set(workspace('/late'))
  await settle()
  base.set(workspace('/new'))
  await settle()
  assert.equal(requests[1].options.signal.aborted, false)
  assert.deepEqual(JSON.parse(requests[2].options.body).paths, ['/new'])
  other.set(workspace())
  await settle()
  assert.equal(requests[1].options.signal.aborted, true)
  requests[1].resolve(Response.json({ paths: { '/late': '/stale' } }))
  requests[2].reject(new Error('Host 未连接'))
  await settle()
  assert.deepEqual(aliases.getSnapshot(), { '/alias': '/real' })
  base.set(workspace('/new'))
  await settle()
  requests[3].resolve(Response.json({ paths: { '/new': '/new-real' } }))
  await settle()
  assert.deepEqual(aliases.getSnapshot(), { '/alias': '/real', '/new': '/new-real' })
  base.set(workspace('/last'))
  assert.equal(requests.length, 5)
  lifetime.abort()
  assert.equal(requests[4].options.signal.aborted, true)
})

test('分批发现只补查新目录，重新打开复用原路径和别名，过期后核对变更', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const { workspace, createSnapshotStore, requests, open } = await fixture(t)
  const base = createSnapshotStore(workspace('/alias', '/physical', '/fallback'))
  const first = open(base)
  base.set(workspace('/alias', '/physical', '/fallback', '/later'))
  assert.deepEqual(JSON.parse(requests[1].options.body).paths, ['/later'])
  assert.equal(requests[0].options.signal.aborted, false)
  requests[1].resolve(Response.json({ paths: { '/later': '/later' } }))
  requests[0].resolve(Response.json({ paths: { '/alias': '/physical', '/physical': '/physical' } }))
  await settle()
  first.lifetime.abort()

  const second = open(base)
  assert.deepEqual(second.paths.getSnapshot(), { '/alias': '/physical' })
  assert.deepEqual(JSON.parse(requests[2].options.body).paths, ['/fallback'])
  requests[2].resolve(Response.json({ paths: {} }))
  await settle()
  assert.deepEqual(second.paths.getSnapshot(), { '/alias': '/physical' })
  second.lifetime.abort()

  t.mock.timers.tick(120_000)
  const third = open(base)
  assert.ok(JSON.parse(requests[3].options.body).paths.includes('/alias'))
  requests[3].resolve(Response.json({ paths: { '/alias': '/alias' } }))
  await settle()
  assert.deepEqual(third.paths.getSnapshot(), {})
  third.lifetime.abort()

  assert.deepEqual(open(base).paths.getSnapshot(), {})
})

test('明确失效的链接解除旧目录映射，临时无法核对的路径保留已知别名', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const { workspace, createSnapshotStore, requests, open } = await fixture(t)
  const base = createSnapshotStore(workspace('/removed', '/offline'))
  const initial = open(base)
  requests[0].resolve(Response.json({ paths: { '/removed': '/repo', '/offline': '/data' } }))
  await settle()
  initial.lifetime.abort()
  t.mock.timers.tick(120_000)
  const refreshed = open(base)
  requests[1].resolve(Response.json({ paths: { '/removed': null } }))
  await settle()
  assert.deepEqual(refreshed.paths.getSnapshot(), { '/offline': '/data' })
  refreshed.lifetime.abort()
  assert.deepEqual(open(base).paths.getSnapshot(), { '/offline': '/data' })
})
