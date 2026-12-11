import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { acpFailure, createAcpSession } from './session.js'
import { acpRequest } from './transport.js'
import { createAcpAccountQuota } from './account-quota.js'

const unavailable = async () => { throw new Error('此 ACP Agent 未提供该操作。') }

function directoryTitle(cwd) {
  return cwd.split(/[\\/]/u).filter(Boolean).at(-1) ?? cwd
}

function adjustCount(counts, key, delta) {
  const count = (counts[key] ?? 0) + delta
  if (count) counts[key] = count
  else delete counts[key]
}

/** 取消一次等待不会中断仍被其他视图使用的目录或事件流。 */
async function waitForRead(operation, signal) {
  if (!signal) return operation
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([operation, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** ACP 来源使用 Agent 原生 ID，聚合控制器负责添加浏览器展示前缀。 */
export function createAcpAdapter(ctx, signal, agent, nativeWorkspaces, open) {
  const infos = new Map()
  const bindings = new Map()
  const retention = new Map()
  const creating = new Map()
  const scopeId = Symbol('ACP session')
  const list = createSnapshotStore({ ids: [], byId: {}, phase: 'pending', projectionsBySession: {} })
  const workspaceList = createSnapshotStore({ items: [], phase: 'pending', state: 'loading', error: null,
    archivedSessionIds: [], pinnedSessionIds: [] })
  const capabilities = createSnapshotStore(undefined)
  const chosenDirectories = nativeWorkspaces ? undefined
    : createSnapshotStore([], { persist: { name: `dsh.acp.${agent.id}.workspace-paths` } })
  let refreshWork
  let catalogError = null
  let phase = 'pending'

  function publish() {
    const native = new Map((nativeWorkspaces?.list.getSnapshot().items ?? []).map(row => [row.path, row]))
    function groupFor(path, timestamp) {
      const time = new Date(timestamp).toISOString()
      return { workspaceId: path, path, title: native.get(path)?.title ?? directoryTitle(path),
        createdAt: time, updatedAt: time, sessionIds: [] }
    }
    const rows = [...infos.values()].map(({ sessionId, cwd, title, updatedAt, blank, running }) => ({
      id: sessionId, cwd, ...(title && { title }), displayTitle: title || directoryTitle(cwd),
      updatedAt: Date.parse(updatedAt) || 0, blank: Boolean(blank), running: Boolean(running),
      retainedBy: retention.get(sessionId)?.getSnapshot().retainedBy ?? {},
    })).sort((a, b) => b.updatedAt - a.updatedAt)
    const groups = new Map()
    for (const row of rows) {
      let group = groups.get(row.cwd)
      if (!group) {
        group = groupFor(row.cwd, row.updatedAt)
        groups.set(row.cwd, group)
      }
      group.sessionIds.push(row.id)
    }
    for (const path of chosenDirectories?.getSnapshot() ?? []) {
      if (!groups.has(path)) groups.set(path, groupFor(path, 0))
    }
    workspaceList.set({ items: [...groups.values()], phase,
      state: catalogError ? 'error' : phase === 'pending' ? 'loading' : 'idle',
      error: catalogError, archivedSessionIds: [], pinnedSessionIds: [] })
    list.set({ ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase, projectionsBySession: {} })
  }

  function remember(sessionId, info, observed) {
    const previous = infos.get(sessionId)
    const next = { ...previous, ...info, ...observed }
    // 目录请求和实时快照可能乱序到达，保留已经显示的较新时间。
    const previousTime = Date.parse(previous?.updatedAt)
    const nextTime = Date.parse(next.updatedAt)
    if (Number.isFinite(previousTime) && !(nextTime >= previousTime)) next.updatedAt = previous.updatedAt
    if (previous && Object.keys(next).every(key => next[key] === previous[key])) return false
    infos.set(sessionId, next)
    return true
  }

  function refresh() {
    return refreshWork ??= (async () => {
      try {
        const result = await acpRequest('sessions', { agentId: agent.id }, signal)
        signal.throwIfAborted()
        capabilities.set(result.capabilities)
        for (const info of result.sessions) remember(info.sessionId, info)
        catalogError = null
      } catch (error) {
        if (!signal.aborted) catalogError = acpFailure(error)
        throw error
      } finally {
        refreshWork = undefined
        if (!signal.aborted) { phase = 'ready'; publish() }
      }
    })()
  }

  function retainInfo(id) {
    if (!retention.has(id)) retention.set(id, createSnapshotStore({ referenceCount: 0, retainedBy: {}, retainedFacets: {} }))
    return retention.get(id)
  }

  function retain(id, options) {
    options.signal?.throwIfAborted()
    const info = infos.get(id)
    if (!info) throw new Error('找不到 ACP 会话。')
    const { source, facets = {}, connection = source !== 'recentViews' } = options
    const observer = retainInfo(id)
    let record = bindings.get(id)
    if (!record) {
      const token = { id }
      const fiber = ctx.plugin(() => {})
      const session = createAcpSession(fiber.ctx.extend({ [scopeId]: token }), signal, agent.id, info, (latest, observed) => {
        if (bindings.get(id)?.token !== token) return
        if (remember(id, latest, observed)) publish()
      }, open)
      record = { ...session, fiber, token, connections: 0 }
      bindings.set(id, record)
    }
    const heldFacets = Object.keys(facets).filter(key => facets[key] === true)
    function shift(delta) {
      observer.update(state => {
        state.referenceCount += delta
        adjustCount(state.retainedBy, source, delta)
        for (const key of heldFacets) adjustCount(state.retainedFacets, key, delta)
      })
      if (connection) record.connections += delta
      publish()
    }
    shift(1)
    if (connection) record.connect()
    const waiter = new AbortController()
    let released = false
    function release() {
      if (released) return
      released = true
      waiter.abort(options.signal?.reason)
      options.signal?.removeEventListener('abort', release)
      shift(-1)
      if (!record.connections) record.disconnect()
      if (!observer.getSnapshot().referenceCount) {
        bindings.delete(id)
        void record.fiber.dispose()
      }
    }
    options.signal?.addEventListener('abort', release, { once: true })
    const ready = waitForRead(connection ? record.ready : Promise.resolve(record.binding), AbortSignal.any([waiter.signal, signal]))
    void ready.catch(() => {})
    return { sessionId: id, binding: record.binding, ready, release, [Symbol.dispose]: release }
  }

  function scopeOf(scope) {
    const token = scope[scopeId]
    if (token && bindings.get(token.id)?.token === token) return token.id
  }

  async function create({ cwd, workspaceId, sessionId } = {}) {
    const directory = cwd ?? workspaceList.getSnapshot().items.find(row => row.workspaceId === workspaceId)?.path
    if (!directory) throw new Error('请先选择新会话的工作目录。')
    const blank = id => infos.get(id)?.blank && infos.get(id).cwd === directory
    const existing = blank(sessionId) ? sessionId : list.getSnapshot().ids.find(blank)
    if (existing) return existing
    let work = creating.get(directory)
    if (!work) {
      work = acpRequest('action', {}, signal, { agentId: agent.id, action: 'new', cwd: directory }).then(({ session }) => {
        remember(session.sessionId, session, { blank: true })
        publish()
        return session.sessionId
      }).finally(() => creating.delete(directory))
      creating.set(directory, work)
    }
    return work
  }

  const sessions = {
    list, create, retain, retainInfo, refresh, scopeOf,
    binding: id => bindings.get(id)?.binding,
    scope: id => bindings.get(id)?.binding.ctx,
    sessionOf: scope => bindings.get(scopeOf(scope))?.binding.session,
    subagentAddress: () => undefined,
    refreshProjections: async () => {},
    searchResultLimit: 0,
    search: async () => ({ ok: true, value: { items: [], hasMore: false } }),
    fork: unavailable,
    async using(target, options, operation) {
      const reference = retain(target, options)
      try {
        await reference.ready
        return await operation(reference)
      } finally {
        reference.release()
      }
    },
  }
  const workspaces = {
    list: workspaceList, initializeDefault: async () => undefined,
    create: chosenDirectories ? async ({ path }) => {
      if (typeof path !== 'string' || !isAbsoluteWorkspacePath(path)) throw new Error('请先选择新会话的工作目录。')
      const previous = chosenDirectories.getSnapshot()
      if (!previous.includes(path)) {
        chosenDirectories.set([...previous, path])
        publish()
      }
      return workspaceList.getSnapshot().items.find(row => row.path === path)
    } : unavailable,
    rename: unavailable, delete: unavailable, insertBefore: unavailable,
    archiveSession: unavailable, unarchiveSession: unavailable, pinSession: unavailable, unpinSession: unavailable,
  }
  if (nativeWorkspaces) ctx.effect(() => nativeWorkspaces.list.subscribe(publish))
  return {
    id: agent.id, name: agent.name, brand: agent.brand, kind: 'acp', sessions, workspaces, capabilities,
    accountQuota: agent.brand ? createAcpAccountQuota(agent, signal) : undefined,
    start: () => refresh().catch(() => {}),
    async loadSession(id, requestSignal) {
      requestSignal?.throwIfAborted()
      if (!infos.has(id)) await waitForRead(refresh(), requestSignal)
      if (!infos.has(id)) throw new Error('找不到 ACP 会话。')
    },
  }
}
