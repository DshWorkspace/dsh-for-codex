import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarnessControllers as assembleHarnessControllers, harnessPresetId, harnessSessionId } from '../src/client/native-dsh/harness-controllers.js'
import { aggregateDirectoryWorkspaceId } from '../src/client/native-dsh/aggregate-workspace-groups.js'

function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

function createHarnessControllers(sources, restore, baseId, options) {
  return assembleHarnessControllers(sources, restore, baseId, { workspaceOrder: observable([]), ...options })
}

function source(id, phase = 'ready') {
  const calls = []
  const scope = Symbol(id)
  const bindings = new Map()
  const retained = new Map()
  const workspace = { workspaceId: `${id}-project`, path: '/project', title: id, sessionIds: ['same', 'blank'] }
  const child = { parentSessionId: 'same', childSessionId: 'child', mode: 'continuable' }
  const summary = (sessionId, fields) => ({ id: sessionId, cwd: '/project', title: '同名会话', displayTitle: '同名会话',
    running: false, retainedBy: {}, blank: false, updatedAt: 700, ...fields })
  const list = observable({ phase, ids: ['same', 'blank'], byId: {
    same: summary('same'), blank: summary('blank', { blank: true }), child: summary('child', { parentId: 'same' }),
  }, projectionsBySession: { same: { values: { subagentCatalog: [{ id: 'child', label: '子会话' }] }, state: 'ready', error: null } } })
  const workspaceList = observable({ phase, items: [workspace], archivedSessionIds: [], pinnedSessionIds: [], error: null, state: 'idle' })

  function retainInfo(sessionId) {
    if (!retained.has(sessionId)) retained.set(sessionId, observable({ referenceCount: 0 }))
    return retained.get(sessionId)
  }

  const sessions = {
    list,
    binding: sessionId => bindings.get(sessionId),
    scope: sessionId => bindings.get(sessionId)?.ctx,
    scopeOf: ctx => ctx[scope],
    sessionOf(ctx) {
      const binding = bindings.get(ctx[scope])
      return binding?.ctx === ctx ? binding.session : undefined
    },
    retainInfo,
    subagentAddress: sessionId => sessionId === 'child' ? child : undefined,
    refreshProjections: async sessionId => { calls.push(['refreshProjections', sessionId]) },
    searchResultLimit: 2,
    async search(query, signal) {
      calls.push(['search', query, signal])
      if (list.getSnapshot().phase === 'pending') throw new Error('来源断开')
      return { ok: true, value: { items: [{ sessionId: 'same', snippet: id }], hasMore: false } }
    },
    retain(target, options) {
      options.signal?.throwIfAborted()
      calls.push(['retain', target, options])
      const sessionId = typeof target === 'string' ? target : target.childSessionId
      if (!(sessionId in list.getSnapshot().byId)) throw new Error('找不到原生会话')
      const info = retainInfo(sessionId)
      if (!bindings.has(sessionId)) {
        const state = observable({ sessionId, running: false, subagent: sessionId === 'child' ? { address: child } : null })
        const eventSource = observable({ revision: 0, entries: [{ event: { seq: 1, data: { text: id } } }] })
        const session = { sessionId, ...state,
          beginSubmission() { return { requestId: `${this.sessionId}-request`, abandon() {} } },
          async prompt(content, mode, signal, requestId) {
            signal?.throwIfAborted()
            calls.push(['prompt', this.sessionId, content, mode, signal, requestId])
            return { ok: true, value: { accepted: true } }
          },
        }
        bindings.set(sessionId, { sessionId, session, eventSource, ctx: { [scope]: sessionId } })
      }
      const binding = bindings.get(sessionId)
      info.set({ referenceCount: info.getSnapshot().referenceCount + 1 })
      const release = () => {
        const referenceCount = info.getSnapshot().referenceCount - 1
        info.set({ referenceCount })
        if (!referenceCount) bindings.delete(sessionId)
      }
      return { sessionId, binding, ready: Promise.resolve(binding), release, [Symbol.dispose]: release }
    },
    async create(options) {
      calls.push(['create', options])
      if (options.sessionId != null) assert.equal(options.sessionId, 'blank')
      return options.sessionId ?? 'new'
    },
    async fork({ onCreated, ...options }) {
      calls.push(['fork', options])
      onCreated?.('fork')
      return 'fork'
    },
  }
  const setMembership = (key, sessionId, add) => {
    const current = workspaceList.getSnapshot()
    const ids = new Set(current[key])
    if (add) ids.add(sessionId)
    else ids.delete(sessionId)
    workspaceList.set({ ...current, [key]: [...ids] })
  }
  const workspaces = {
    list: workspaceList,
    async initializeDefault(signal) { calls.push(['initializeDefault', signal]); return workspace },
    async create(input) { calls.push(['createWorkspace', input]); return workspace },
    async rename(workspaceId, name) { calls.push(['rename', workspaceId, name]); return { ...workspace, title: name } },
    async delete(workspaceId) { calls.push(['delete', workspaceId]) },
    async insertBefore(workspaceId, before) { calls.push(['insertBefore', workspaceId, before]) },
    async insertSessionBefore(workspaceId, sessionId, before) {
      calls.push(['insertSessionBefore', workspaceId, sessionId, before]); return workspace
    },
    async archiveSession(sessionId, options) {
      calls.push(['archive', sessionId, options]); setMembership('archivedSessionIds', sessionId, true)
    },
    async unarchiveSession(sessionId) { setMembership('archivedSessionIds', sessionId, false) },
    async pinSession(sessionId) { setMembership('pinnedSessionIds', sessionId, true) },
    async unpinSession(sessionId) { setMembership('pinnedSessionIds', sessionId, false) },
  }
  return { id, sessions, workspaces, calls, workspace }
}

test('侧栏来源筛选与工作区计数共享可见成员，切换来源不改写完整目录', () => {
  for (const base of ['dsh', 'codex']) {
    const workspaceAgents = observable(null)
    const sources = [source(base), source('grok')]
    const { workspaces, sessions } = createHarnessControllers(sources, undefined, base, { workspaceAgents })
    const catalog = workspaces.list.getSnapshot()
    const state = { ...catalog, archivedFilter: 'default' }
    const list = sessions.list.getSnapshot()
    const { sidebarFilter } = workspaces
    const rows = () => sidebarFilter.getSnapshot().filterRows(catalog.items, list, state)
    const visible = []
    const stop = sidebarFilter.subscribe(() => visible.push(rows().flatMap(row => row.sessionIds)))
    assert.strictEqual(rows(), catalog.items)
    workspaceAgents.set([base])
    workspaceAgents.set(['grok'])
    workspaceAgents.set([])
    workspaceAgents.set(null)
    assert.deepEqual(visible, [['same', 'blank'], ['grok:same', 'grok:blank'], [], catalog.items[0].sessionIds])
    assert.strictEqual(workspaces.list.getSnapshot(), catalog)
    stop()
    workspaceAgents.set([])
    assert.equal(visible.length, 4)
  }
})

test('聚合页按显示 ID 组合 Agents 和 exec 筛选，同名的其他来源与原始顺序不受影响', () => {
  for (const base of ['dsh', 'codex']) {
    const codex = source('codex')
    const other = source('dsh')
    const workspaceAgents = observable(null)
    const execId = harnessSessionId('codex', 'same', base)
    const otherId = harnessSessionId('dsh', 'same', base)
    const ids = new Set([execId])
    const execFilter = codex.workspaces.execFilter = observable({ ids, showExec: false })
    const { workspaces, sessions } = createHarnessControllers([other, codex], undefined, base, { workspaceAgents })
    const catalog = workspaces.list.getSnapshot()
    const original = [...catalog.items[0].sessionIds]
    const visible = () => {
      const filter = workspaces.sidebarFilter.getSnapshot()
      const rows = filter.filterRows(catalog.items, sessions.list.getSnapshot(), { ...catalog, archivedFilter: 'default' })
      const members = rows.flatMap(row => row.sessionIds)
      assert.equal(filter.includesSource(execId), members.includes(execId))
      return members.filter(id => id === execId || id === otherId)
    }
    assert.deepEqual(visible(), [otherId])
    workspaceAgents.set(['codex'])
    assert.deepEqual(visible(), [])
    execFilter.set({ ids, showExec: true })
    assert.deepEqual(visible(), [execId])
    workspaceAgents.set(['dsh'])
    assert.deepEqual(visible(), [otherId])
    workspaceAgents.set(null)
    assert.deepEqual(visible(), original.filter(id => id === execId || id === otherId))
    assert.deepEqual(workspaces.list.getSnapshot().items[0].sessionIds, original)
  }
})

test('整组归档只交给具有批量接口的唯一工作区，目录归组变化后不会误操作主来源', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  dsh.workspaces.archiveAllSessions = async id => { dsh.calls.push(id); return ['same'] }
  const paths = observable({})
  const view = codex.workspaces.list.getSnapshot()
  codex.workspaces.list.set({ ...view, items: [{ ...codex.workspace, path: '/alias' }] })
  const combined = createHarnessControllers([dsh, codex], undefined, 'dsh', { paths })
  const id = combined.workspaces.list.getSnapshot().items.find(row => row.path === '/project').workspaceId
  assert.deepEqual(await combined.workspaces.archiveAllSessions(id), ['same'])
  assert.equal(combined.archiveWorkspaceTarget('codex:codex-project'), undefined)
  paths.set({ '/alias': '/project' })
  assert.equal(combined.archiveWorkspaceTarget(id), undefined)
  await assert.rejects(combined.workspaces.archiveAllSessions(id), /单一来源/)
  assert.deepEqual(dsh.calls, ['dsh-project'])
  assert.deepEqual(codex.calls, [])
})

test('失效子会话只清理同一个待恢复的导航地址', async () => {
  const { clearUnavailableChildSelection } = await import('../src/client/native-dsh/harness-selection.js')
  const saved = { sessionId: 'codex:child', subagentAddress: { parentSessionId: 'codex:parent', childSessionId: 'codex:child' } }
  const selection = observable(saved)
  clearUnavailableChildSelection(undefined, selection, saved)
  assert.deepEqual(selection.getSnapshot(), { sessionId: 'codex:child' })
  selection.set({ sessionId: 'dsh-current' })
  clearUnavailableChildSelection(undefined, selection, saved)
  assert.deepEqual(selection.getSnapshot(), { sessionId: 'dsh-current' })
})

test('极简聚合保留 Codex 原生 ID，且 ACP 与同 ID 会话独立写入', async () => {
  const codex = source('codex')
  const grok = source('grok')
  const { sessions, workspaces, sessionIdentity } = createHarnessControllers([codex, grok], undefined, 'codex')
  assert.equal(harnessSessionId('codex', 'same', 'codex'), 'same')
  assert.deepEqual(sessions.list.getSnapshot().ids, ['same', 'blank', 'grok:same', 'grok:blank'])
  assert.deepEqual(sessionIdentity('same'), { sourceId: 'codex', nativeId: 'same' })
  assert.deepEqual(workspaces.list.getSnapshot().items[0].sessionIds, ['same', 'blank', 'grok:same', 'grok:blank'])
  for (const id of ['same', 'grok:same']) {
    await sessions.using(id, { source: 'mainView' }, ({ binding }) => binding.session.prompt([], 'queue'))
  }
  assert.equal(codex.calls.find(([action]) => action === 'prompt')[1], 'same')
  assert.equal(grok.calls.find(([action]) => action === 'prompt')[1], 'same')
  assert.equal(await sessions.create({ workspaceId: 'codex-project', agentPreset: harnessPresetId('grok') }), 'grok:blank')
})

test('Codex 目录离线时极简聚合仍就绪到 ACP 来源', () => {
  const codex = source('codex', 'pending')
  const grok = source('grok')
  const { sessions, workspaces } = createHarnessControllers([codex, grok], undefined, 'codex')
  assert.equal(sessions.list.getSnapshot().phase, 'ready')
  assert.equal(workspaces.list.getSnapshot().phase, 'ready')
  const ref = sessions.retain('grok:same', { source: 'mainView' })
  assert.equal(ref.binding.sessionId, 'grok:same')
  ref.release()
})

test('聚合工作区拖动同时处理不同来源并保留暂时不在目录里的位置', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  const grok = source('grok')
  const codexView = codex.workspaces.list.getSnapshot()
  const grokView = grok.workspaces.list.getSnapshot()
  codex.workspaces.list.set({ ...codexView, items: [{ ...codex.workspace, path: '/codex' }] })
  grok.workspaces.list.set({ ...grokView, items: [{ ...grok.workspace, path: '/grok' }] })
  const workspaceOrder = observable([])
  const { workspaces } = createHarnessControllers([dsh, codex, grok], undefined, 'dsh', { workspaceOrder })
  const ids = () => workspaces.list.getSnapshot().items.map(row => row.workspaceId)
  const paths = () => workspaces.list.getSnapshot().items.map(row => row.path)
  const [dshId, codexId, grokId] = ids()
  await workspaces.insertBefore(grokId, dshId)
  assert.deepEqual(paths(), ['/grok', '/project', '/codex'])
  assert.deepEqual(workspaceOrder.getSnapshot(), [grokId, dshId, codexId])
  assert.deepEqual([...dsh.calls, ...grok.calls, ...codex.calls], [])
  grok.workspaces.list.set({ ...grokView, phase: 'pending', items: [] })
  await workspaces.insertBefore(codexId, dshId)
  assert.deepEqual(paths(), ['/codex', '/project'])
  grok.workspaces.list.set({ ...grokView, items: [{ ...grok.workspace, path: '/grok' }] })
  assert.deepEqual(paths(), ['/grok', '/codex', '/project'])
})

test('已核对的目录别名共享工作区显示身份，创建沿用目标来源的原始工作区', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  const paths = observable({ '/alias': '/project' })
  const codexView = codex.workspaces.list.getSnapshot()
  codex.workspaces.list.set({ ...codexView, items: [{ ...codex.workspace,
    workspaceId: 'project:codex', path: '/alias' }] })
  const raw = codex.sessions.list.getSnapshot()
  codex.sessions.list.set({ ...raw, byId: { ...raw.byId, blank: { ...raw.byId.blank, cwd: '/alias' } } })
  const combined = createHarnessControllers([dsh, codex], undefined, 'dsh', { paths })
  const [workspace] = combined.workspaces.list.getSnapshot().items
  assert.equal(combined.workspaces.list.getSnapshot().items.length, 1)
  assert.equal(workspace.path, '/project')
  assert.ok(workspace.workspaceAliases.includes(aggregateDirectoryWorkspaceId('/alias')))
  assert.deepEqual(workspace.sessionIds, ['same', 'blank', 'codex:same', 'codex:blank'])
  const request = { workspaceId: workspace.workspaceId, agentPreset: harnessPresetId('codex') }
  await combined.sessions.create(request)
  assert.equal(codex.calls[0][1].workspaceId, 'project:codex')
  const blank = combined.sessions.list.getSnapshot().byId['codex:blank']
  assert.equal(blank.cwd, workspace.path)
  assert.equal(blank.nativeCwd, '/alias')
  assert.equal(await combined.sessions.create({ workspaceId: workspace.workspaceId, sessionId: blank.id }), 'codex:blank')
  assert.deepEqual(codex.calls.at(-1), ['create', { workspaceId: 'project:codex', sessionId: 'blank' }])
  await assert.rejects(combined.workspaces.rename(workspace.workspaceId, 'ambiguous'), /来源/)
  await combined.workspaces.rename('dsh-project', 'explicit DSH')
  assert.deepEqual(dsh.calls.at(-1), ['rename', 'dsh-project', 'explicit DSH'])

  // Codex 启动清单已核对的路径在聚合新的路径请求返回前也可恢复草稿。
  codex.sessions.list.set({ ...raw, byId: { ...raw.byId,
    blank: { ...raw.byId.blank, cwd: '/alias', workspacePath: '/project' } } })
  const opening = createHarnessControllers([dsh, codex], undefined, 'dsh')
  assert.equal(opening.sessions.list.getSnapshot().byId['codex:blank'].cwd, '/project')
  assert.equal(opening.sessions.list.getSnapshot().byId['codex:blank'].nativeCwd, '/alias')
})

test('极简聚合的 ACP 名称可与 Codex 原生工作区前缀相同', async () => {
  const codex = source('codex')
  const agent = source('project')
  codex.workspaces.list.set({ ...codex.workspaces.list.getSnapshot(),
    items: [{ ...codex.workspace, workspaceId: 'project:fixture' }] })
  agent.workspaces.list.set({ ...agent.workspaces.list.getSnapshot(),
    items: [{ ...agent.workspace, workspaceId: '/other', path: '/other' }] })
  const { workspaces, workspaceIdentity } = createHarnessControllers([codex, agent], undefined, 'codex')
  const [original, external] = workspaces.list.getSnapshot().items
  assert.equal(original.workspaceId, aggregateDirectoryWorkspaceId('/project'))
  assert.deepEqual(workspaceIdentity(original.workspaceId), { sourceId: 'codex', nativeId: 'project:fixture' })
  assert.deepEqual(workspaceIdentity(external.workspaceId), { sourceId: 'project', nativeId: '/other' })
  await workspaces.rename(original.workspaceId, 'Codex 原生项目')
  assert.deepEqual(codex.calls.at(-1), ['rename', 'project:fixture', 'Codex 原生项目'])
  assert.equal(agent.calls.length, 0)
})

test('极简聚合的 Codex 专属控件识别原始会话，保留 ACP 来源边界', async t => {
  const { codexDisplaySessionId, codexNativeSessionId, codexNativeWorkspaceId } = await import('../src/client/native-dsh/codex-session-id.js')
  const before = globalThis.__DSH_CODEX_WEB_MODE__
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = before })
  globalThis.__DSH_CODEX_WEB_MODE__ = { standalone: true, acpAgents: [{ id: 'grok' }, { id: 'project' }] }
  assert.equal(codexDisplaySessionId('same'), 'same')
  assert.equal(codexNativeSessionId('same'), 'same')
  assert.equal(codexNativeSessionId('grok:same'), undefined)
  assert.equal(codexNativeSessionId(undefined), undefined)
  assert.equal(codexNativeWorkspaceId('project:fixture'), 'project:fixture')
})

test('聚合在控制器已经可用时单独等待保存的外部会话恢复', async () => {
  const dsh = source('dsh')
  const codex = source('codex', 'pending')
  const restore = observable(false)
  const { sessions, workspaces } = createHarnessControllers([dsh, codex], restore)
  let changed = 0
  const unsubscribe = sessions.list.subscribe(() => changed++)
  assert.equal(workspaces.list.getSnapshot().phase, 'ready')
  assert.equal(sessions.list.getSnapshot().phase, 'pending')
  await sessions.using('same', { source: 'mainView' }, ({ binding }) => {
    assert.equal(binding.sessionId, 'same')
  })
  restore.set(true)
  assert.equal(changed, 1)
  assert.equal(sessions.list.getSnapshot().phase, 'ready')
  unsubscribe()
})

test('原始 ID 相同的会话独立列出、绑定、提交和归档', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  const aggregate = createHarnessControllers([dsh, codex])
  const { sessions, workspaces } = aggregate
  const external = harnessSessionId('codex', 'same')
  assert.equal(external, 'codex:same')
  assert.deepEqual(aggregate.sessionIdentity('same'), { sourceId: 'dsh', nativeId: 'same' })
  assert.deepEqual(aggregate.sessionIdentity(external), { sourceId: 'codex', nativeId: 'same' })
  assert.deepEqual(sessions.list.getSnapshot().ids, ['same', 'blank', 'codex:same', 'codex:blank'])
  assert.deepEqual(workspaces.list.getSnapshot().items.map(({ workspaceId, sessionIds }) => ({ workspaceId, sessionIds })),
    [{ workspaceId: aggregateDirectoryWorkspaceId('/project'), sessionIds: ['same', 'blank', 'codex:same', 'codex:blank'] }])

  const controller = new AbortController()
  const options = { source: 'mainView', facets: { conversation: true }, signal: controller.signal }
  const native = sessions.retain('same', options)
  await sessions.using(external, options, async ref => {
    assert.strictEqual(ref.binding, await ref.ready)
    assert.strictEqual(ref.binding, sessions.binding(external))
    assert.strictEqual(ref.binding.ctx, sessions.scope(external))
    assert.strictEqual(ref.binding.session, sessions.sessionOf(ref.binding.ctx))
    assert.equal(sessions.scopeOf(ref.binding.ctx), external)
    assert.equal(ref.binding.session.sessionId, external)
    assert.equal(ref.binding.session.getSnapshot().sessionId, external)
    assert.strictEqual(ref.binding.session.getSnapshot(), ref.binding.session.getSnapshot())
    assert.strictEqual(native.binding, dsh.sessions.binding('same'))
    assert.notStrictEqual(ref.binding, native.binding)
    assert.equal(ref.binding.eventSource.getSnapshot().entries[0].event.data.text, 'codex')
    assert.equal(native.binding.eventSource.getSnapshot().entries[0].event.data.text, 'dsh')

    const content = [{ type: 'text', text: '原生身份' }]
    for (const { binding } of [native, ref]) {
      const { requestId } = binding.session.beginSubmission()
      assert.equal((await binding.session.prompt(content, 'queue', controller.signal, requestId)).ok, true)
    }
    for (const owner of [dsh, codex]) {
      assert.deepEqual(owner.calls, [['retain', 'same', options], ['prompt', 'same', content, 'queue', controller.signal, 'same-request']])
    }
  })
  assert.equal(sessions.binding(external), undefined)
  native.release()
  await workspaces.archiveSession(external, { stopActivity: true })
  assert.deepEqual(workspaces.list.getSnapshot().archivedSessionIds, [external])
  assert.deepEqual(codex.workspaces.list.getSnapshot().archivedSessionIds, ['same'])
  assert.deepEqual(dsh.workspaces.list.getSnapshot().archivedSessionIds, [])
  await workspaces.pinSession('same')
  assert.deepEqual(workspaces.list.getSnapshot().pinnedSessionIds, ['same'])
  await workspaces.unpinSession('same')
  await workspaces.unarchiveSession(external)
  assert.deepEqual(workspaces.list.getSnapshot().pinnedSessionIds, [])
  assert.deepEqual(workspaces.list.getSnapshot().archivedSessionIds, [])
})

test('外部来源掉线与重连保留 DSH 可用性及独立快照生命周期', async () => {
  const dsh = source('dsh')
  const codex = source('codex', 'pending')
  const { sessions, workspaces } = createHarnessControllers([dsh, codex])
  const sessionSnapshot = sessions.list.getSnapshot()
  const workspaceSnapshot = workspaces.list.getSnapshot()
  assert.equal(sessionSnapshot.phase, 'ready')
  assert.equal(workspaceSnapshot.phase, 'ready')
  const active = sessions.retain('same', { source: 'mainView' })
  let listChanges = 0
  let workspaceChanges = 0
  const releaseList = sessions.list.subscribe(() => listChanges++)
  const releaseWorkspaces = workspaces.list.subscribe(() => workspaceChanges++)
  const controller = new AbortController()
  assert.deepEqual(await sessions.search('查找', controller.signal), { ok: true, value: {
    items: [{ sessionId: 'same', snippet: 'dsh' }], hasMore: false,
  } })

  const staleExternal = codex.sessions.list.getSnapshot()
  codex.sessions.list.set({ ...staleExternal, phase: 'ready' })
  assert.equal(listChanges, 1)
  assert.equal(workspaceChanges, 0)
  assert.strictEqual(workspaces.list.getSnapshot(), workspaceSnapshot)
  assert.strictEqual(sessions.binding('same'), active.binding)
  const firstExternal = sessions.retain('codex:same', { source: 'mainView' })
  const old = firstExternal.binding
  firstExternal.release()
  const nextExternal = sessions.retain('codex:same', { source: 'mainView' })
  assert.notStrictEqual(nextExternal.binding, old)
  assert.equal(sessions.sessionOf(old.ctx), undefined)
  assert.strictEqual(await nextExternal.ready, nextExternal.binding)
  nextExternal.release()
  assert.deepEqual((await sessions.search('查找', controller.signal)).value.items.map(item => item.sessionId), ['same', 'codex:same'])
  controller.abort()
  await assert.rejects(sessions.search('查找', controller.signal), { name: 'AbortError' })
  assert.throws(() => sessions.retain('codex:same', { source: 'mainView', signal: controller.signal }), { name: 'AbortError' })
  releaseList()
  releaseWorkspaces()
  active.release()
})

test('聚合工作区的多行观察共享上游订阅，最后一行离开后释放', () => {
  const codex = source('codex')
  const store = codex.workspaces.list
  const subscribe = store.subscribe
  let active = 0
  store.subscribe = listener => {
    const stop = subscribe(listener)
    active++
    return () => { active--; stop() }
  }
  const { workspaces } = createHarnessControllers([source('dsh'), codex])
  const changes = []
  const stops = Array.from({ length: 100 }, (_, i) => workspaces.list.subscribe(() => changes.push(i)))
  assert.equal(active, 1)
  stops.pop()()
  store.set({ ...store.getSnapshot(), pinnedSessionIds: ['same'] })
  assert.deepEqual(changes, Array.from({ length: 99 }, (_, i) => i))
  for (const stop of stops) stop()
  assert.equal(active, 0)
})

test('聚合页的单行运行状态不改变其他摘要和工作区，真实活动继续重排', () => {
  const codex = source('codex')
  const { sessions, workspaces } = createHarnessControllers([source('dsh'), codex])
  const before = sessions.list.getSnapshot()
  const workspace = workspaces.list.getSnapshot()
  const raw = codex.sessions.list.getSnapshot()
  const update = fields => codex.sessions.list.set({ ...raw, byId: {
    ...raw.byId, same: { ...raw.byId.same, ...fields },
  } })
  update({ running: true, title: '新标题' })
  const after = sessions.list.getSnapshot()
  assert.equal(after.byId['codex:same'].running, true)
  assert.equal(after.byId['codex:blank'], before.byId['codex:blank'])
  assert.equal(after.byId['codex:child'], before.byId['codex:child'])
  assert.equal(after.ids, before.ids)
  assert.equal(workspaces.list.getSnapshot(), workspace)
  update({ updatedAt: 9999 })
  assert.equal(workspaces.list.getSnapshot().items[0].updatedAt, new Date(9999).toISOString())
})

test('聚合侧栏内容搜索只查询勾选来源，并透传 Codex 归档筛选', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  const agent = source('agent')
  const signal = new AbortController().signal
  codex.sessions.search = async (query, signal, archiveFilter) => {
    codex.calls.push(['search', query, signal, archiveFilter])
    return { ok: true, value: { items: [{ sessionId: 'same', snippet: 'from Codex' }], hasMore: true } }
  }
  const { sessions } = createHarnessControllers([dsh, codex, agent])
  assert.deepEqual(await sessions.search('内容', signal, { sourceIds: new Set(['codex']), archivedFilter: 'only' }), {
    ok: true, value: { items: [{ sessionId: 'codex:same', snippet: 'from Codex' }], hasMore: true },
  })
  assert.deepEqual(codex.calls, [['search', '内容', signal, 'only']])
  assert.deepEqual(dsh.calls, [])
  assert.deepEqual(agent.calls, [])
  assert.deepEqual(await sessions.search('内容', signal, { sourceIds: new Set() }), {
    ok: true, value: { items: [], hasMore: false },
  })
})

test('显式来源只能复用自己的草稿，项目路由保留原生工作区身份', async () => {
  const dsh = source('dsh')
  const codex = source('codex')
  const grok = source('grok')
  grok.workspaces.list.set({ ...grok.workspaces.list.getSnapshot(), items: [{ ...grok.workspace, path: '/Project' }] })
  const grokList = grok.sessions.list.getSnapshot()
  grok.sessions.list.set({ ...grokList, byId: Object.fromEntries(Object.entries(grokList.byId)
    .map(([id, row]) => [id, { ...row, cwd: '/Project' }])) })
  const { sessions, workspaces, workspaceIdentity } = createHarnessControllers([dsh, codex, grok])
  assert.equal(harnessPresetId('codex'), 'harness:codex')
  assert.equal(sessions.list.getSnapshot().byId['codex:blank'].projectionValues.agentPreset, 'harness:codex')
  assert.equal(sessions.list.getSnapshot().byId['codex:same'].projectionValues?.agentPreset, undefined)
  assert.deepEqual(workspaces.list.getSnapshot().items.map(item => item.workspaceId),
    ['/project', '/Project'].map(aggregateDirectoryWorkspaceId))
  assert.deepEqual(workspaceIdentity('dsh-project'), { sourceId: 'dsh', nativeId: 'dsh-project' })
  assert.equal(await sessions.create({ workspaceId: 'dsh-project', sessionId: 'blank', agentPreset: harnessPresetId('codex') }), 'codex:blank')
  assert.deepEqual(codex.calls, [['create', { workspaceId: 'codex-project', sessionId: 'blank' }]])
  assert.equal(await sessions.create({ workspaceId: 'dsh-project', sessionId: 'codex:blank', agentPreset: 'native-preset' }), 'blank')
  assert.deepEqual(dsh.calls, [['create', { workspaceId: 'dsh-project', sessionId: 'blank', agentPreset: 'native-preset' }]])
  await workspaces.rename('dsh-project', '新名称')
  assert.deepEqual(dsh.calls.at(-1), ['rename', 'dsh-project', '新名称'])
  await workspaces.insertSessionBefore('dsh-project', 'codex:same', 'same')
  assert.deepEqual(codex.calls.at(-1), ['insertSessionBefore', 'codex-project', 'same', undefined])
  const renamed = await workspaces.rename('grok:grok-project', 'Grok 项目')
  assert.deepEqual(grok.calls, [['rename', 'grok-project', 'Grok 项目']])
  assert.equal(renamed.workspaceId, aggregateDirectoryWorkspaceId('/Project'))
  assert.equal(await sessions.create({ workspaceId: 'grok:grok-project' }), 'grok:blank')
  assert.deepEqual(grok.calls.at(-1), ['create', { workspaceId: 'grok-project', sessionId: 'blank' }])
  assert.equal(await sessions.create({ workspaceId: 'dsh-project', agentPreset: harnessPresetId('grok') }), 'grok:new')
  assert.deepEqual(grok.calls.at(-1), ['create', { cwd: '/project' }])
  assert.equal(await sessions.create({ workspaceId: 'grok:pending-project' }), 'grok:new')
  assert.deepEqual(grok.calls.at(-1), ['create', { workspaceId: 'pending-project' }])
})

test('外部子会话的地址和分叉结果使用同一展示身份', async () => {
  const native = source('dsh')
  const codex = source('codex')
  const { sessions } = createHarnessControllers([native, codex])
  const child = { parentSessionId: 'codex:same', childSessionId: 'codex:child', mode: 'continuable' }
  const list = sessions.list.getSnapshot()
  assert.equal(list.byId['codex:child'].parentId, 'codex:same')
  assert.equal(list.projectionsBySession['codex:same'].values.subagentCatalog[0].id, 'codex:child')
  assert.deepEqual(sessions.subagentAddress('codex:child'), child)
  const retained = sessions.retain(child, { source: 'mainView' })
  assert.deepEqual(retained.binding.session.getSnapshot().subagent.address, child)
  assert.deepEqual(codex.calls.at(-1)[1], { parentSessionId: 'same', childSessionId: 'child', mode: 'continuable' })
  assert.throws(() => sessions.retain({ ...child, parentSessionId: 'same' }, { source: 'mainView' }))
  retained.release()

  await sessions.refreshProjections('codex:child')
  const created = []
  const fork = await sessions.fork({ sessionId: 'codex:same', atSeq: 7, allowMigration: false, onCreated: id => created.push(id) })
  assert.deepEqual(created, ['codex:fork'])
  assert.equal(fork, 'codex:fork')
  assert.deepEqual(codex.calls.slice(-2), [['refreshProjections', 'child'], ['fork', { sessionId: 'same', atSeq: 7, allowMigration: false }]])
})

test('环境先于工作区更新主目录时，新建不复用旧草稿，多根 DSH 不与同目录 Codex 合并', async () => {
  const dsh = source('dsh'), codex = source('codex')
  dsh.workspace.defaultEnvironmentId = 'native'
  const environments = observable([])
  const unavailableDirectories = observable(new Set(['/offline']))
  Object.assign(dsh.workspaces, {
    environments, unavailableDirectories,
    checkResources(resources) { return resources.some(row => this.unavailableDirectories.getSnapshot().has(row.path)) },
    async updateEnvironment(environmentId, resources) { this.environments.set([{ environmentId, resources }]) },
  })
  const { sessions, workspaces } = createHarnessControllers([dsh, codex])
  assert.equal(workspaces.list.getSnapshot().items.length, 1)
  const folders = [{ kind: 'dir', path: '/project' }, { kind: 'dir', path: '/offline' }]
  await workspaces.updateEnvironment('native', folders)
  assert.strictEqual(workspaces.environments, environments)
  assert.strictEqual(workspaces.unavailableDirectories, unavailableDirectories)
  assert.equal(await workspaces.checkResources(folders), true)
  assert.equal(workspaces.list.getSnapshot().items.length, 2)
  await workspaces.updateEnvironment('native', [{ kind: 'dir', path: '/new' }, ...folders])
  const row = workspaces.list.getSnapshot().items.find(item => item.defaultEnvironmentId === 'native')
  assert.equal(row.path, '/new')
  assert.equal(await sessions.create({ workspaceId: row.workspaceId }), 'new')
  assert.deepEqual(dsh.calls.at(-1), ['create', { workspaceId: 'dsh-project' }])
  assert.equal(dsh.workspace.path, '/project')
  assert.deepEqual(codex.calls, [])
})

test('聚合搜索同时消费 DSH 流与外部结果，保留进度、来源隔离和旧查询入口', async t => {
  const dsh = source('dsh'), codex = source('codex')
  delete dsh.sessions.search
  const ready = Promise.withResolvers()
  dsh.sessions.searchStream = async function* (request, signal) {
    assert.equal(signal, t.signal)
    dsh.calls.push(request)
    await ready.promise
    yield { type: 'matches', items: [{ sessionId: 'same', snippet: 'DSH', highlights: [], field: 'prompt' }] }
    yield { type: 'done', complete: false, available: true, hasMore: true, progress: { state: 'indexing' } }
  }
  codex.sessions.search = async (query, signal, filter, seen) => {
    codex.calls.push([query, filter, seen])
    return { ok: true, value: { items: [{ sessionId: 'hidden', snippet: 'skip' }, { sessionId: 'same', snippet: '中[X]' }], hasMore: false } }
  }
  const { sessions } = createHarnessControllers([dsh, codex])
  const request = { query: '[x]', archived: 'only', seen: ['codex:hidden', 'hidden2'], continuation: true, expanded: true }
  const stream = sessions.searchStream(request, t.signal)
  const first = await stream.next()
  assert.deepEqual(codex.calls, [['[x]', 'only', ['hidden']]])
  assert.deepEqual(dsh.calls[0], { ...request, seen: ['hidden2'] })
  assert.deepEqual(first.value.items.map(item => [item.sessionId, item.highlights]), [['codex:same', [{ start: 1, end: 4 }]]])
  ready.resolve()
  const remaining = await Array.fromAsync(stream)
  assert.equal(remaining[0].items[0].sessionId, 'same')
  assert.deepEqual(remaining.slice(1), [{ type: 'done', complete: false, available: true, hasMore: true, progress: { state: 'indexing' } }])
  const legacy = await sessions.search('word', t.signal, { sourceIds: new Set(['dsh']), archivedFilter: 'show' })
  assert.ok(legacy.ok && legacy.value.hasMore)
  assert.deepEqual(dsh.calls.at(-1), { query: 'word', archived: 'include' })
  assert.deepEqual(legacy.value.items.map(item => item.sessionId), ['same'])
})

test('流式搜索允许单个来源失败，遵循来源筛选并传播取消', async () => {
  const dsh = source('dsh', 'pending'), codex = source('codex')
  const { sessions } = createHarnessControllers([dsh, codex])
  const controller = new AbortController()
  const search = ids => Array.fromAsync(sessions.searchStream({ query: 'word' }, controller.signal, ids))
  const results = await search()
  assert.deepEqual(results[0].items.map(item => item.sessionId), ['codex:same'])
  await assert.rejects(search(new Set(['dsh'])), /来源断开/)
  assert.equal(codex.calls.length, 1)
  controller.abort()
  await assert.rejects(search(), { name: 'AbortError' })
})
