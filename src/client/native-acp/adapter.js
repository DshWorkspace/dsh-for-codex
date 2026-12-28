import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { hubParent } from '../../shared/acp-presets.js'
import { isLocalSessionId } from '../../shared/local-session.js'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { acpDefaults } from './defaults.js'
import { acpFailure, acpSubagentAddress, createAcpSession } from './session.js'
import { watchSubscription } from '../web-subscriptions.js'
import { directoryTitle } from '../api.js'
import { acpRequest } from './transport.js'
import { createAcpAccountQuota } from './account-quota.js'
import { attachAcpHistory } from './history.js'
import { searchResultLimit } from '../thread-search.js'
import { streamSessionSearch } from '../native-dsh/session-search.js'
import { acpHistorySupport } from '../../shared/acp-history.js'
import { waitForRead } from '../../shared/wait-for-read.js'
import { usingSession } from '../native-dsh/harness-controllers.js'
import { externalWorkspaceDirectories } from '../native-dsh/aggregate-workspace-paths.js'
import { retentionFor, retainSession } from '../native-dsh/session-retention.js'
import { savedAntigravitySessions } from './antigravity-extension/drafts.js'

/** ACP 来源使用 Agent 原生 ID，聚合控制器负责添加浏览器展示前缀。 */
export function createAcpAdapter(ctx, signal, agent, nativeWorkspaces, open) {
  const web = agent.connection === 'web-ui' && hubParent(globalThis.location)
  const opencode = agent.connection === 'opencode'
  const nativeDirectory = agent.connection === 'agent-host' || opencode
  const infos = new Map()
  if (web) for (const info of savedAntigravitySessions(agent.id)) infos.set(info.sessionId, info)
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
  // OpenCode 的改名和归档也可能更新时间，阅读进度只对齐已完成的原生执行。
  function activityTime(info) {
    return opencode ? info.idle ?? 0 : Date.parse(info.updatedAt) || 0
  }
  function mark(id, unread) {
    const info = infos.get(id)
    if (!info || info.parentId) return
    const previous = receipts.getSnapshot()
    if (capabilities.getSnapshot()?.agentHost && info.unread !== unread) {
      void action(id, 'unread', { value: unread }).catch(() => refresh().catch(() => {}))
    } else if (opencode && !unread && !info.running && !info.blank && info.idle > (info.readThrough ?? 0)
      && info.idle > (previous[id] ?? 0)) {
      // 主视图只确认已加载的轮次。侧栏手动标已读使用当前目录，即使最近视图缓存的是上一轮。
      if (retention.get(id)?.getSnapshot().retainedBy.mainView && bindings.get(id)?.idle !== info.idle) return
      void action(id, 'unread', { value: false, idle: info.idle }).catch(() => refresh().catch(() => {}))
    }
    receipts.set({ ...previous, [id]: unread ? null : activityTime(info) })
  }
  function unreadIds() {
    const values = receipts.getSnapshot()
    return [...infos.keys()].filter(id => {
      const info = infos.get(id)
      if (capabilities.getSnapshot()?.agentHost) return !isArchived(id) && !info.running && info.unread
      if (info.parentId || isArchived(id) || info.running) return false
      // 新浏览器可以直接沿用 OpenCode 已记录的查看时间。没有任一端回执时不把历史全标未读。
      if (!Object.hasOwn(values, id) && !(opencode && info.readThrough != null)) return false
      if (values[id] === null) return true
      // 外部客户端的查看记录只补充自动回执，手动未读仍归本浏览器。
      const read = agent.connection === 'web-ui' || opencode ? Math.max(values[id] ?? 0, info.readThrough ?? 0) : values[id]
      return !info.blank && !checkingPrompts.has(info) && info.hasPrompts !== false && read < activityTime(info)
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
    // 编队按 byId 追溯直接父级，DSH 会话面板按父级目录展开。工作区与未读清单只枚举根会话。
    const rows = []
    const byId = Object.create(null)
    const projectionsBySession = Object.create(null)
    for (const info of infos.values()) {
      const { sessionId: id, cwd, parentId, updatedAt, blank, running, worktree, model } = info
      const title = (parentId && infos.get(parentId)?.childLabels?.[id]) || info.title
      const waiting = opencode ? info.webWaiting
        : web && running && (info.webWaiting || (info.waiting && (info.openQuestion ? 'question' : 'approval')))
      const row = byId[id] = {
        id, cwd, ...(worktree && { worktree }), ...(model && { model }), ...(title && { title }), displayTitle: title || directoryTitle(cwd),
        ...(info.hubActive && { hubActive: true }),
        ...(waiting && { webWaiting: waiting }),
        updatedAt: Date.parse(updatedAt) || 0, blank: Boolean(blank), running: Boolean(running),
        retainedBy: retention.get(id)?.getSnapshot().retainedBy ?? {},
      }
      const address = acpSubagentAddress(info)
      if (!address) {
        rows.push(row)
        continue
      }
      row.origin = 'subagent'
      row.parentId = parentId
      const projection = projectionsBySession[parentId] ??= { state: 'ready', error: null, values: { subagentCatalog: [] } }
      projection.values.subagentCatalog.push({ id, label: title, mode: address.mode, createdAt: row.updatedAt })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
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
    list.set({ ids: rows.map(row => row.id), byId, phase, projectionsBySession })
  }

  function registerDirectory(path) {
    const previous = chosenDirectories.getSnapshot()
    if (previous.includes(path)) return false
    chosenDirectories.set([...previous, path])
    return true
  }

  function remember(sessionId, info, observed, completedInBackground = false) {
    const previous = infos.get(sessionId)
    const next = { ...previous, ...info, ...observed }
    if (info && !Object.hasOwn(info, 'title')) delete next.title
    // 正文和 iframe 都可能早于原生审批回执。目录确认的等待优先，处理后不再沿用旧页面标记。
    if (web && next.webWaiting) next.running = true
    if (!next.running || next.webWaiting) delete next.waiting
    // 目录请求和实时快照可能乱序到达，保留已经显示的较新时间。
    const previousTime = Date.parse(previous?.updatedAt)
    const nextTime = Date.parse(next.updatedAt)
    if (Number.isFinite(previousTime) && !(nextTime >= previousTime)) next.updatedAt = previous.updatedAt
    if (nextTime > previousTime && !observed?.hasPrompts) delete next.hasPrompts
    if (previous) {
      if (next.childLabels && previous.childLabels && Object.keys(next.childLabels).length === Object.keys(previous.childLabels).length
        && Object.entries(next.childLabels).every(([id, label]) => previous.childLabels[id] === label)) next.childLabels = previous.childLabels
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
    if (previous && !next.parentId && !next.blank && !next.running && (previous.running || nextTime > previousTime)) {
      const reads = receipts.getSnapshot()
      // 终端可能仅更新空闲摘要，消息时间仍等于离开时的已读回执。保留手动未读标记。
      if (!Object.hasOwn(reads, sessionId) || (completedInBackground && reads[sessionId] === Date.parse(next.updatedAt))) {
        receipts.set({ ...reads, [sessionId]: previous.running ? 0 : activityTime(previous) })
      }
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
        const result = await acpRequest('sessions', { agentId: agent.id, ...(web && { web: '1' }) }, signal)
        signal.throwIfAborted()
        capabilities.set(result.capabilities)
        const ids = new Set()
        for (const info of result.sessions) {
          ids.add(info.sessionId)
          const current = infos.get(info.sessionId)
          const hub = { hubActive: info.hubActive === true, webWaiting: info.webWaiting }
          if (current === before.get(info.sessionId)) remember(info.sessionId, info, hub)
          // 正文流可能在清单返回前更新运行时间，后台交互和撤销仍需采纳这次目录结果。
          else if ((web || opencode) && current) remember(info.sessionId, undefined, hub)
        }
        if (result.capabilities?.sessionCapabilities?.list) {
          for (const [id, info] of before) {
            // OpenCode 创建时即持久化，完整原生目录也能确认空白或此前运行的会话已被删除。
            if (!ids.has(id) && (opencode || info.parentId || !info.blank && !info.running) && infos.get(id) === info) infos.delete(id)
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

  const retainInfo = id => retentionFor(retention, id)

  function retain(target, options) {
    options.signal?.throwIfAborted()
    const id = typeof target === 'string' ? target : target.childSessionId
    const info = infos.get(id)
    if (!info || typeof target !== 'string' && target.parentSessionId !== info.parentId) throw new Error('找不到 ACP 会话。')
    const { source, connection = source !== 'recentViews' } = options
    const observer = retainInfo(id)
    let record = bindings.get(id)
    if (!record) {
      const token = { id }
      const fiber = ctx.plugin(() => {})
      const session = createAcpSession(fiber.ctx.extend({ [scopeId]: token }), signal, agent.id, info, (latest, observed) => {
        if (bindings.get(id)?.token !== token || !infos.has(id)) return
        const { log, turns, status, ...state } = observed
        // 切走后跟随终端轮次和定时唤醒。断线和重连时的加载帧都不能证明本轮结束。
        const background = status !== undefined && !observer.getSnapshot().connectionCount
        if (background && status !== 'running' && status !== 'idle') return
        if (log) {
          updateHistory(log, turns)
          if (opencode) record.idle = status === 'idle' ? latest?.idle : undefined
          if (web && (status === 'idle' || status === 'running')) record.turns = turns
          if (turns.length) state.hasPrompts = true
        }
        if (latest?.running) state.running = true
        const completed = background && status === 'idle'
        if (completed) record.disconnect()
        if (remember(id, latest, state, completed)) publish()
      }, open, requestId => {
        if (infos.get(id)?.firstPromptId) return
        const submitted = submittedDrafts.getSnapshot()
        const pending = submitted.find(item => item.sessionId === id)
        if ((!info.blank && !pending) || pending?.requestId === requestId) return
        submittedDrafts.set([...submitted.filter(item => item !== pending), { sessionId: id, requestId }])
      }, web)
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
      record = { ...session, fiber, token }
      bindings.set(id, record)
    }
    const lifetime = options.signal ? AbortSignal.any([options.signal, signal]) : signal
    const reference = retainSession(observer, record.binding, connection ? record.ready : undefined,
      { ...options, signal: lifetime }, info => {
        // agy 的标准目录没有外部终端运行状态，定时等待期间也要继续接收唤醒。
        const { running, acpCapabilities, acpManagement } = record.binding.session.getSnapshot()
        const following = info.retainedBy.recentViews && acpCapabilities?.antigravity
          && (running && acpManagement?.attached === false || acpManagement?.tasks?.some(task => task.scheduled))
        if (!info.connectionCount && !following) record.disconnect()
        if (!info.referenceCount) {
          bindings.delete(id)
          void record.fiber.dispose()
        }
        publish()
      })
    publish()
    if (connection) record.connect()
    return reference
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
    if (web) {
      // 只有官方输入框实际发送时才由 Hub 分配会话 ID。草稿不写入 agy 目录。
      const id = 'web-new-' + randomUUID()
      remember(id, { sessionId: id, cwd: directory, blank: true, webDraft: true, updatedAt: new Date().toISOString() })
      publish()
      return id
    }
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
    subagentAddress: id => acpSubagentAddress(infos.get(id)),
    // 完整目录已随列表下发，不为每个子级重新请求所有分页。
    refreshProjections: async () => { if (phase === 'pending') await refresh() },
    searchResultLimit,
    searchStream: streamSessionSearch,
    async search(query, requestSignal, filter = 'default', seen) {
      try {
        const combined = requestSignal ? AbortSignal.any([requestSignal, signal]) : signal
        const nativeArchive = acpHistorySupport(capabilities.getSnapshot()).archive
        const result = await acpRequest('action', {}, combined, {
          agentId: agent.id, action: 'search', query, filter, ...(seen?.length && { seen }),
          ...(!nativeArchive && { archived: archived.getSnapshot() }),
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
    using: usingSession,
  }
  const workspaces = {
    ...externalWorkspaceDirectories(),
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
    if (nativeDirectory || agent.brand === 'antigravity') {
      watchSubscription(open, 'acp', new URLSearchParams({ agentId: agent.id, catalog: '1' }), signal,
        async () => {
          // 不丢失正在拉清单时到达的另一端更新。
          await refreshWork?.catch(() => {})
          await refresh()
        }, () => {})
    }
    if (!nativeDirectory && !web) {
      const timer = setInterval(update, 30000)
      signal.addEventListener('abort', () => clearInterval(timer), { once: true })
    }
  }
  if (nativeWorkspaces) ctx.effect(() => nativeWorkspaces.list.subscribe(publish))
  return {
    id: agent.id, name: agent.name, brand: agent.brand, connection: agent.connection, kind: 'acp', sessions, workspaces, capabilities,
    web: web && {
      info: id => infos.get(id),
      // 共享当前视图已经读取的原生轮次索引，不为核对提交打开第二条历史流。
      observeInputs(id, receive) {
        if (isLocalSessionId(id)) return
        const ref = retain(id, { source: 'mainView' })
        const record = bindings.get(id)
        let previous, count
        const sync = () => {
          const { turns } = record
          // 增量回复复用同一轮次数组。只有新输入或完整历史替换需要再次核对。
          if (!turns || previous === turns && count === turns.length) return
          previous = turns
          count = turns.length
          receive(turns, id)
        }
        const stop = ref.binding.eventSource.subscribe(sync)
        sync()
        return () => { stop(); ref.release() }
      },
      changed(rows) {
        let changed = false
        for (const { cascadeId, summary } of rows) {
          const info = infos.get(cascadeId)
          const waiting = Boolean(summary?.waitingSteps?.length)
          if (info && !info.parentId && !info.webWaiting && Boolean(info.waiting) !== waiting) {
            infos.set(cascadeId, { ...info, waiting })
            changed = true
          }
        }
        if (changed) publish()
      },
      // 服务已按本机摘要核对归属。先让导航取得正式会话，再释放旧草稿。
      adopt(previous, info, select) {
        remember(info.sessionId, info)
        if (isLocalSessionId(previous)) registerDirectory(info.cwd)
        publish()
        select(info.sessionId)
        if (isLocalSessionId(previous)) {
          infos.delete(previous)
          publish()
        }
      },
    },
    modelOptions: acpDefaults(agent.id).options,
    accountQuota: createAcpAccountQuota(agent, signal, capabilities, web),
    start: () => refresh().catch(() => {}),
    async loadSession(id, requestSignal) {
      requestSignal?.throwIfAborted()
      if (!infos.has(id)) await waitForRead(refresh(), requestSignal)
      if (!infos.has(id)) throw new Error(agent.connection === 'agent-host'
        ? 'Grok 原生目录中没有该会话，旧版会话可切回 ACP 查看。' : '找不到 ACP 会话。')
    },
  }
}
