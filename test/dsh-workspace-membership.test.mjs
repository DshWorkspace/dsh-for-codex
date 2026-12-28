import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createWorkspaceMembershipRoute } from '../src/host/workspace-membership.mjs'
import { installWorkspaceMembership } from '../src/client/native-dsh/workspace-membership.js'

function store(snapshot) {
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { snapshot = next; for (const fn of [...listeners]) fn() },
  }
}

function fixture(t) {
  const effects = []
  const calls = []
  const rows = {
    blank: { blank: true }, a: {}, b: {}, child: { origin: 'subagent' }, existing: {}, 'codex:other': {},
  }
  const states = new Map(Object.entries(rows).map(([sessionId, row]) => [sessionId,
    store({ sessionId, openState: 'loading', blank: !!row.blank })]))
  for (const [id, state] of states) state.projections = { faceOf: () => store({ blank: !!rows[id].blank }) }
  const selection = store({})
  const held = new Set()
  const native = {
    sessions: { list: store({ byId: rows }), binding: id => ({ session: states.get(id) }),
      retain(id) { held.add(id); return { release: () => held.delete(id) } } },
    workspaces: { list: store({ phase: 'ready', items: [{ sessionIds: ['existing'] }] }) },
  }
  const entry = { locale: 'workspace', component() {}, inject: () => ({ open(id) { selection.set({ sessionId: id }) } }) }
  let send
  const ctx = {
    ...native,
    uiWorkspace: { selection },
    on: () => () => {}, slots: { entries: () => [entry] },
    inject: (_, use) => use(ctx), effect: install => effects.push(install()),
    conversation: { sendSession(...args) { return send(...args) } },
    logger: { warn: () => {} },
  }
  const saved = globalThis.document
  globalThis.document = { baseURI: 'http://host.test/' }
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls.push(JSON.parse(init.body))
    return Response.json({ ok: true })
  })
  installWorkspaceMembership(ctx, native, id => !id.startsWith('codex:'))
  t.after(() => {
    for (const effect of effects.reverse()) effect?.()
    globalThis.document = saved
  })
  return { states, calls, selection, held, open: entry.inject().open,
    submit(id, respond) {
      send = respond
      return ctx.conversation.sendSession({ ...states.get(id), sessionId: id }, 'hello', [], 'queue')
    } }
}

test('原生草稿发送被拒未登记，确认晚于来源切换时仍只登记发送的那条', async t => {
  const { submit, calls, selection, held } = fixture(t)
  const failed = await submit('blank', async () => ({ kind: 'error' }))
  assert.equal(failed.kind, 'error')
  assert.equal(held.size, 0)
  assert.deepEqual(calls, [])
  const pending = Promise.withResolvers()
  const sent = submit('blank', () => pending.promise)
  selection.set({ sessionId: 'codex:other' })
  assert(held.has('blank'))
  pending.resolve({ kind: 'success' })
  assert.equal((await sent).kind, 'success')
  await settle()
  assert.deepEqual(calls, [{ sessionId: 'blank' }])
  assert.equal(held.size, 0)
})

test('编辑环境后按原环境身份校正聚合草稿，旧路径留给其他项目时不会选错行', async t => {
  const original = { workspaceId: 'old', defaultEnvironmentId: 'native' }
  const next = { ...original, workspaceId: 'new' }
  const list = store({ items: [original] })
  const aligned = []
  const edit = { options: { id: 'workspace.edit-project' }, component() {}, inject: () => ({
    async saveProject(project, change) {
      assert.strictEqual(project, original)
      if (change.resources) list.set({ items: [{ workspaceId: 'old', defaultEnvironmentId: 'other' }, next] })
    },
  }) }
  const scope = {
    workspaces: { list }, conversation: { sendSession() {} },
    uiWorkspace: { realignBlank: id => aligned.push(id) },
    slots: { entries: name => name === 'shell.overlay' ? [edit] : [] },
    on: () => () => {}, effect: install => t.after(install()), inject: (_, use) => use(scope),
  }
  installWorkspaceMembership(scope, { sessions: {}, workspaces: {} })
  await edit.inject().saveProject(original, { title: '改名' })
  assert.deepEqual(aligned, [])
  await edit.inject().saveProject(original, { resources: [{ kind: 'dir', path: '/new' }] })
  assert.deepEqual(aligned, ['new'])
})

test('原生摘要滞后时重新核对已打开的会话，空白占位不归入', async t => {
  const { states, open, calls } = fixture(t)
  const state = states.get('b')
  state.projections = { faceOf: () => store({ blank: true }) }
  open('b')
  state.set({ openState: 'open', blank: false })
  await settle()
  assert.deepEqual(calls, [])
})

test('历史仅在主动打开并载入成功后归入一条，恢复、预读和失效的打开不触发', async t => {
  const { states, calls, selection, open } = fixture(t)
  const finish = id => states.get(id).set({ ...states.get(id).getSnapshot(), openState: 'open' })
  selection.set({ sessionId: 'a' })
  finish('a')
  open('b')
  selection.set({ sessionId: 'a' })
  finish('b')
  for (const id of ['existing', 'child', 'blank', 'codex:other']) {
    open(id)
    finish(id)
  }
  await settle()
  assert.deepEqual(calls, [])
  open('a')
  await settle()
  assert.deepEqual(calls, [{ sessionId: 'a' }])
})

test('会话打开失败不归入，重新主动打开后等待成功再写入', async t => {
  const { states, open, calls } = fixture(t)
  const state = states.get('b')
  open('b')
  state.set({ openState: 'error' })
  state.set({ openState: 'loading' })
  assert.deepEqual(calls, [])
  open('b')
  assert.deepEqual(calls, [])
  state.set({ openState: 'open' })
  await settle()
  assert.deepEqual(calls, [{ sessionId: 'b' }])
})

test('Host 从单个会话头核对工作目录，复用已有工作区且不迁移同目录历史', async () => {
  const rows = []
  const reads = []
  const stored = { a: { id: 'a', cwd: process.cwd() }, b: { id: 'b', cwd: process.cwd() },
    child: { id: 'child', cwd: process.cwd(), origin: 'subagent' }, missing: { id: 'missing' } }
  const ctx = {
    sessions: { get: () => undefined },
    sessionPersistence: { async stat(id) { reads.push(id); return { header: stored[id] } } },
    workspaceRegistry: {
      list: () => rows,
      async create(path) {
        assert.equal(path, process.cwd())
        if (!rows.length) rows.push({ path, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } })
        return rows[0]
      },
    },
  }
  const route = createWorkspaceMembershipRoute(ctx)
  const post = sessionId => route.fetch(new Request('http://host.test' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, path: '/unverified' }),
    }))
  await Promise.all([post('a'), post('a')])
  await post('a')
  assert(!reads.includes('b'))
  assert.deepEqual(rows.map(row => row.sessionIds), [['a']])
  assert.deepEqual(await (await post('missing')).json(), { attached: false })
  assert.deepEqual(await (await post('child')).json(), { attached: false })
  assert.deepEqual(rows.map(row => row.sessionIds), [['a']])
  ctx.workspaceRegistry.findByMainDirectory = async () => [rows[0], { sessionIds: [] }]
  assert.deepEqual(await (await post('b')).json(), { attached: false })
  assert.deepEqual(rows[0].sessionIds, ['a'])
  ctx.workspaceRegistry.findByMainDirectory = async () => rows
  await post('b')
  assert.deepEqual(rows.map(row => row.sessionIds), [['a', 'b']])
})
