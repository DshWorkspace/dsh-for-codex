import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { acpDefaults } from './defaults.js'
import { acpFailure, createAcpSession } from './session.js'
import { watchSubscription } from '../web-subscriptions.js'
import { acpRequest } from './transport.js'
import { createAcpAccountQuota } from './account-quota.js'
import { attachAcpHistory } from './history.js'
import { searchResultLimit } from '../thread-search.js'
import { acpHistorySupport } from '../../shared/acp-history.js'
import { waitForRead } from '../../shared/wait-for-read.js'

function directoryTitle(cwd) {
  return cwd.split(/[\\/]/u).filter(Boolean).at(-1) ?? cwd
}

function adjustCount(counts, key, delta) {
  const count = (counts[key] ?? 0) + delta
  if (count) counts[key] = count
  else delete counts[key]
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

  const preference = (key, initial) => createSnapshotStore(initial, { persist: { name: 'dsh.acp.' + agent.id + '.' + key } })
  const chosenDirectories = preference('workspace-paths', [])
  const directoryCreatedAt = preference('workspace-created-at', {})
  // 仅保留本浏览器已提交的草稿身份。切换来源导致观察流关闭后，可从目录回读 Agent 确认。
  const submittedDrafts = preference('submitted-drafts', [])
  const titles = preference('workspace-titles', {})
  const pinned = preference('pins', [])
  const archived = preference('archived', [])
  const receipts = preference('reading', {})
  const checkingPrompts = new WeakSet()
  function toggle(store, id, enabled) {
    const ids = store.getSnapshot().filter(value => value !== id)
    store.set(enabled ? [...ids, id] : ids)
    publish()
  }
  function isArchived(id) {
    return acpHistorySupport(capabilities.getSnapshot()).archive
      ? infos.get(id)?.archived === true : archived.getSnapshot().includes(id)
  }
  function mark(id, unread) {
    if (capabilities.getSnapshot()?.agentHost && infos.get(id)?.unread !== unread) {
      void action(id, 'unread', { value: unread }).catch(() => refresh().catch(() => {}))
    }
    receipts.set({ ...receipts.getSnapshot(), [id]: unread ? null : Date.parse(infos.get(id)?.updatedAt) || 0 })
  }
  function unreadIds() {
    const values = receipts.getSnapshot()
    return [...infos.keys()].filter(id => {
      const info = infos.get(id)
      if (capabilities.getSnapshot()?.agentHost) return !isArchived(id) && !info.running && info.unread
      if (isArchived(id) || info.running || !Object.hasOwn(values, id)) return false
      return values[id] === null || (!info.blank && !checkingPrompts.has(info)
        && info.hasPrompts !== false && values[id] < Date.parse(info.updatedAt))
    })
  }
  async function action(sessionId, action, fields) {
    const info = infos.get(sessionId)
    if (!info) throw new Error('找不到 ACP 会话。')
    const result = await acpRequest('action', {}, signal, { agentId: agent.id, sessionId, action, cwd: info.cwd, ...fields })
    if (result.session) {
      remember(result.session.sessionId, result.session)
      publish()
    }
    return result
  }

  async function setArchived(id, value) {
    if (isArchived(id) === value) return
    if (acpHistorySupport(capabilities.getSnapshot()).archive) await action(id, value ? 'archive' : 'unarchive')
    else toggle(archived, id, value)
  }
  let refreshWork
  let catalogError = null
  let phase = 'pending'
  let activityTimer
  signal.addEventListener('abort', () => clearTimeout(activityTimer), { once: true })

  function publish() {
    clearTimeout(activityTimer)
    activityTimer = undefined
    const native = new Map((nativeWorkspaces?.list.getSnapshot().items ?? []).map(row => [row.path, row]))
    function groupFor(path, timestamp) {
      const createdAt = directoryCreatedAt.getSnapshot()[path] ?? timestamp
      return { workspaceId: path, path, title: titles.getSnapshot()[path] ?? native.get(path)?.title ?? directoryTitle(path),
        registered: chosenDirectories.getSnapshot().includes(path),
        createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(timestamp || createdAt).toISOString(), sessionIds: [] }
    }
    const rows = [...infos.values()].map(({ sessionId, cwd, title, updatedAt, blank, running, worktree, model }) => ({
      id: sessionId, cwd, ...(worktree && { worktree }), ...(model && { model }), ...(title && { title }), displayTitle: title || directoryTitle(cwd),
      updatedAt: Date.parse(updatedAt) || 0, blank: Boolean(blank), running: Boolean(running),
      retainedBy: retention.get(sessionId)?.getSnapshot().retainedBy ?? {},
    })).sort((a, b) => b.updatedAt - a.updatedAt)
    const groups = new Map()
    for (const row of rows) {
      let group = groups.get(row.cwd)
      if (!group) {
        group = groupFor(row.cwd, isArchived(row.id) ? 0 : row.updatedAt)
        groups.set(row.cwd, group)
      }
      group.sessionIds.push(row.id)
    }
    for (const path of chosenDirectories?.getSnapshot() ?? []) {
      if (!groups.has(path)) groups.set(path, groupFor(path, 0))
    }
    workspaceList.set({ items: [...groups.values()], phase,
      state: catalogError ? 'error' : phase === 'pending' ? 'loading' : 'idle',
      error: catalogError, archivedSessionIds: rows.filter(row => isArchived(row.id)).map(row => row.id),
      pinnedSessionIds: capabilities.getSnapshot()?.agentHost
        ? rows.filter(row => infos.get(row.id).pinned).map(row => row.id)
        : pinned.getSnapshot().filter(id => infos.has(id)) })
    list.set({ ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase, projectionsBySession: {} })
  }

  function registerDirectory(path) {
    const previous = chosenDirectories.getSnapshot()
    if (previous.includes(path)) return false
    chosenDirectories.set([...previous, path])
    return true
  }

  function remember(sessionId, info, observed) {
    const previous = infos.get(sessionId)
    const next = { ...previous, ...info, ...observed }
    if (info && !Object.hasOwn(info, 'title')) delete next.title
    // 目录请求和实时快照可能乱序到达，保留已经显示的较新时间。
    const previousTime = Date.parse(previous?.updatedAt)
    const nextTime = Date.parse(next.updatedAt)
    if (Number.isFinite(previousTime) && !(nextTime >= previousTime)) next.updatedAt = previous.updatedAt
    if (nextTime > previousTime && !observed?.hasPrompts) delete next.hasPrompts
    if (previous) {
      // JSON 帧里的附加目录每次都是新数组，同一组路径不应触发目录重排。
      if (next.additionalDirectories && next.additionalDirectories.length === previous.additionalDirectories?.length
        && next.additionalDirectories.every((path, index) => path === previous.additionalDirectories[index])) {
        next.additionalDirectories = previous.additionalDirectories
      }
      const changed = Object.keys({ ...previous, ...next }).filter(key => next[key] !== previous[key])
      if (!changed.length) return false
      if (observed?.running && changed.length === 1 && changed[0] === 'updatedAt') {
        // 正文实时发布，目录只合并仍在运行的纯时间变化。改名、结束和切换视图会提前刷新。
        infos.set(sessionId, next)
        activityTimer ??= setTimeout(publish, 1000)
        return false
      }
    }
    if (previous && !next.blank && !next.running && (previous.running || nextTime > previousTime)
      && !Object.hasOwn(receipts.getSnapshot(), sessionId)) {
      receipts.set({ ...receipts.getSnapshot(), [sessionId]: previous.running ? 0 : previousTime })
    }
    infos.set(sessionId, next)
    if (next.firstPromptId) {
      const submitted = submittedDrafts.getSnapshot()
      const pending = submitted.find(item => item.sessionId === sessionId)
      if (pending) {
        submittedDrafts.set(submitted.filter(item => item !== pending))
        if (pending.requestId === next.firstPromptId && isAbsoluteWorkspacePath(next.cwd)) registerDirectory(next.cwd)
      }
    }
    return true
  }

  // Grok 的会话初始化钩子也会刷新目录时间。仅核对可能自动变成未读的项，保留用户的原回执。
  async function checkGrokPrompts() {
    const checks = []
    for (const id of unreadIds()) {
      const info = infos.get(id)
      if (info.firstPromptId || info.hasPrompts !== undefined || receipts.getSnapshot()[id] === null) continue
      checkingPrompts.add(info)
      checks.push(action(id, 'hasPrompts').then(result => {
        // 新的活动会替换 info，迟到的旧索引只影响旧对象。缺少索引时沿用目录判断。
        if (typeof result.hasPrompts === 'boolean') info.hasPrompts = result.hasPrompts
      }).finally(() => checkingPrompts.delete(info)))
    }
    if (checks.length) {
      // 目录先发布，只有自动未读提示需要等待索引。
      phase = 'ready'
      publish()
      await Promise.allSettled(checks)
    }
  }

  function refresh() {
    return refreshWork ??= (async () => {
      try {
        const before = new Map(infos)
        const result = await acpRequest('sessions', { agentId: agent.id }, signal)
        signal.throwIfAborted()
        capabilities.set(result.capabilities)
        const ids = new Set()
        for (const info of result.sessions) {
          ids.add(info.sessionId)
          if (infos.get(info.sessionId) === before.get(info.sessionId)) remember(info.sessionId, info)
        }
        if (result.capabilities?.sessionCapabilities?.list) {
          for (const [id, info] of before) {
            if (!ids.has(id) && !info.blank && !info.running && infos.get(id) === info) infos.delete(id)
          }
        }
        catalogError = null
        if (result.capabilities?.grok) await checkGrokPrompts()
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
        if (bindings.get(id)?.token !== token || !infos.has(id)) return
        const { log, turns, ...state } = observed
        if (log) {
          updateHistory(log, turns)
          if (turns.length) state.hasPrompts = true
        }
        if (latest?.running) state.running = true
        if (remember(id, latest, state)) publish()
      }, open, requestId => {
        if (infos.get(id)?.firstPromptId) return
        const submitted = submittedDrafts.getSnapshot()
        const pending = submitted.find(item => item.sessionId === id)
        if ((!info.blank && !pending) || pending?.requestId === requestId) return
        submittedDrafts.set([...submitted.filter(item => item !== pending), { sessionId: id, requestId }])
      })
      const updateHistory = attachAcpHistory(session.binding, capabilities, (op, fields) => action(id, op, fields),
        () => setArchived(id, false))
      session.binding.session.rename = async title => {
        try {
          await action(id, 'rename', { title })
          return { ok: true }
        } catch (error) {
          return { ok: false, error: acpFailure(error) }
        }
      }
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

  async function create({ cwd, workspaceId, sessionId, additionalDirectories = [] } = {}) {
    const directory = cwd ?? workspaceList.getSnapshot().items.find(row => row.workspaceId === workspaceId)?.path
    if (!directory) throw new Error('请先选择新会话的工作目录。')
    const roots = capabilities.getSnapshot()?.sessionCapabilities?.additionalDirectories
      ? [...new Set(additionalDirectories.filter(path => path !== directory && isAbsoluteWorkspacePath(path)))] : []
    const key = JSON.stringify([directory, roots])
    const blank = id => infos.get(id)?.blank && !isArchived(id) && infos.get(id).cwd === directory
      && JSON.stringify(infos.get(id).additionalDirectories ?? []) === JSON.stringify(roots)
    const existing = blank(sessionId) ? sessionId : list.getSnapshot().ids.find(blank)
    if (existing) return existing
    let work = creating.get(key)
    if (!work) {
      const defaults = acpDefaults(agent.id).selections.getSnapshot()
      work = acpRequest('action', {}, signal, { agentId: agent.id, action: 'new', cwd: directory,
        ...(Object.keys(defaults).length && { defaults }),
        ...(roots.length && { additionalDirectories: roots }) }).then(({ session }) => {
        remember(session.sessionId, session, { blank: true })
        publish()
        return session.sessionId
      }).finally(() => creating.delete(key))
      creating.set(key, work)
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
    searchResultLimit,
    async search(query, requestSignal, filter = 'default') {
      try {
        const combined = requestSignal ? AbortSignal.any([requestSignal, signal]) : signal
        const nativeArchive = acpHistorySupport(capabilities.getSnapshot()).archive
        const result = await acpRequest('action', {}, combined, {
          agentId: agent.id, action: 'search', query, filter, ...(!nativeArchive && { archived: archived.getSnapshot() }),
        })
        let changed = false
        const items = []
        for (const { sessionId, snippet, info } of result.items) {
          if (info && !infos.has(sessionId)) changed = remember(sessionId, info) || changed
          if (filter === 'show' || isArchived(sessionId) === (filter === 'only')) items.push({ sessionId, snippet })
        }
        if (changed) publish()
        return { ok: true, value: { items, hasMore: result.hasMore } }
      } catch (error) {
        return { ok: false, error: acpFailure(error) }
      }
    },
    async fork({ sessionId, atSeq, onCreated }) {
      const anchor = atSeq === undefined ? undefined : sessions.binding(sessionId)?.session.turnAtEnd(atSeq)
      if (atSeq !== undefined && !anchor) throw new Error('此轮没有可用的分支位置。')
      const { session } = await action(sessionId, 'fork', anchor)
      onCreated?.(session.sessionId)
      return session.sessionId
    },
    async deleteSession(id) {
      await action(id, 'delete')
      bindings.get(id)?.disconnect()
      infos.delete(id)
      submittedDrafts.set(submittedDrafts.getSnapshot().filter(item => item.sessionId !== id))
      toggle(pinned, id, false)
      toggle(archived, id, false)
      receipts.update(state => { delete state[id] })
    },
    mark, unreadIds, receipts,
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
    async create({ path }) {
      if (typeof path !== 'string' || !isAbsoluteWorkspacePath(path)) throw new Error('请先选择新会话的工作目录。')
      // 只记录显式添加。首发补登记和恢复旧路径均不产生新的排序时间。
      if (registerDirectory(path)) {
        directoryCreatedAt.update(state => { state[path] = Date.now() })
        publish()
      }
      return workspaceList.getSnapshot().items.find(row => row.path === path)
    },
    async rename(path, title) {
      titles.set({ ...titles.getSnapshot(), [path]: title })
      publish()
      return workspaceList.getSnapshot().items.find(row => row.path === path)
    },
    async delete(path) {
      titles.update(state => { delete state[path] })
      directoryCreatedAt.update(state => { delete state[path] })
      toggle(chosenDirectories, path, false)
    },
    archiveSession: id => setArchived(id, true),
    unarchiveSession: id => setArchived(id, false),
    pinSession: async id => capabilities.getSnapshot()?.agentHost ? action(id, 'pin', { value: true }) : toggle(pinned, id, true),
    unpinSession: async id => capabilities.getSnapshot()?.agentHost ? action(id, 'pin', { value: false }) : toggle(pinned, id, false),
  }
  // 无活动会话时原生目录也能在别处变化，重新聚焦后立即核对。
  if (typeof window !== 'undefined') {
    const update = () => { if (document.visibilityState === 'visible') void refresh().catch(() => {}) }
    window.addEventListener('focus', update, { signal })
    if (agent.connection === 'agent-host') {
      watchSubscription(open, 'acp', new URLSearchParams({ agentId: agent.id, catalog: '1' }), signal,
        async () => {
          // 不丢失正在拉清单时到达的另一端更新。
          await refreshWork?.catch(() => {})
          await refresh()
        }, () => {})
    } else {
      const timer = setInterval(update, 30000)
      signal.addEventListener('abort', () => clearInterval(timer), { once: true })
    }
  }
  if (nativeWorkspaces) ctx.effect(() => nativeWorkspaces.list.subscribe(publish))
  return {
    id: agent.id, name: agent.name, brand: agent.brand, kind: 'acp', sessions, workspaces, capabilities,
    modelOptions: acpDefaults(agent.id).options,
    accountQuota: createAcpAccountQuota(agent, signal, capabilities),
    start: () => refresh().catch(() => {}),
    async loadSession(id, requestSignal) {
      requestSignal?.throwIfAborted()
      if (!infos.has(id)) await waitForRead(refresh(), requestSignal)
      if (!infos.has(id)) throw new Error(agent.connection === 'agent-host'
        ? 'Grok 原生目录中没有该会话，旧版会话可切回 ACP 查看。' : '找不到 ACP 会话。')
    },
  }
}
