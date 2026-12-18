import { groupThreads, reuseOrder, reuseWorkspace, threadTitle } from '../workspaces.js'
import { pinnedSectionId } from '../../shared/thread-sections.js'
import { subagentAddress, subagentPath } from './subagents.js'
import { readPage } from '../api.js'

const noRetention = {}
const mainRetention = { mainView: 1 }

export function remoteFailure(message) {
  return { code: 'codex/history', message }
}

/** 从原生只读接口补齐单个会话，保留目录加载和会话绑定各自的生命周期。 */
export async function loadCodexThread(catalog, threadId, signal) {
  const { threads, childThreads } = catalog.store.getSnapshot()
  if (!childThreads[threadId] && !threads.some(thread => thread.id === threadId)) {
    const { thread } = await readPage('thread-summary', { threadId }, signal)
    if (!thread) throw new Error('原生会话已不可用。')
    catalog.acceptThread(thread)
  }
  signal?.throwIfAborted()
}

/** 先把原生线程补入同一个目录，再交给 DSH 打开。 */
export async function openCodexThread(catalog, navigation, threadId, signal, displaySessionId = id => id) {
  await loadCodexThread(catalog, threadId, signal)
  navigation?.openSession(displaySessionId(threadId))
}

/** 聚合草稿为原生导航提供规范目录，执行仍使用来源实际的工作目录。 */
export function nativeSessionCwd(summary) {
  return summary?.nativeCwd ?? summary?.cwd
}

/** 网页草稿编辑器按当前工作目录查询，原生会话仍由 Host 解析线程 ID。 */
export function sessionReadScope(sessions, id, selected, threadId = id) {
  const state = sessions?.binding(id)?.session.getSnapshot?.()
  if (state?.localDraft !== true && selected?.localDraft !== true) return { threadId }
  const cwd = nativeSessionCwd(sessions?.list?.getSnapshot().byId[id]) || selected?.cwd
  return cwd ? { cwd } : undefined
}

/** 设置面板只用已加载的原生线程读取连接和授权状态。网页占位的 idle 只表示输入栏可编辑。 */
export function selectedLoadedThreadId({ selected }) {
  if (!selected || selected.localDraft || selected.archived || selected.status?.type === 'notLoaded') return undefined
  return selected.id
}

function unixMillis(seconds) {
  return Number.isFinite(seconds) ? seconds * 1000 : 0
}

/** DSH 的最近更新以目录确认的活动为准，保留原生摘要里的时间供其他功能读取。 */
export function threadActivityTime(thread, activityByThread) {
  return activityByThread?.[thread.id] ?? unixMillis(thread.updatedAt)
}

function workspaceTimes(group, isProject, byId) {
  let createdAt = Infinity
  let updatedAt = 0
  for (const thread of group.threads) {
    if (!isProject && thread.archived) continue
    const created = unixMillis(thread.createdAt) || byId[thread.id].updatedAt
    if (created) createdAt = Math.min(createdAt, created)
    updatedAt = Math.max(updatedAt, byId[thread.id].updatedAt)
  }
  return {
    createdAt: new Date(unixMillis(group.createdAt) || (Number.isFinite(createdAt) ? createdAt : 0)).toISOString(),
    updatedAt: new Date(unixMillis(group.updatedAt) || updatedAt).toISOString(),
  }
}

function compareWorkspaces(a, b) {
  const aIsProject = a.workspaceId.startsWith('project:')
  const bIsProject = b.workspaceId.startsWith('project:')
  // 稳定排序保留 Codex 项目顺序，目录 ID 让同一时间的目录排序独立于会话清单。
  if (aIsProject !== bIsProject) return aIsProject ? -1 : 1
  if (aIsProject) return 0
  const recency = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  if (recency) return recency
  if (a.workspaceId === b.workspaceId) return 0
  return a.workspaceId < b.workspaceId ? -1 : 1
}

function projectSummary(thread, state, previous) {
  const { id } = thread
  const address = subagentAddress(thread)
  const title = (address && subagentPath(thread)) || threadTitle(thread)
  const cwd = thread.cwd || undefined
  const workspaceId = thread.projectId ? `project:${thread.projectId}` : undefined
  const path = thread.blank && state.workspacePaths?.[cwd]
  const workspacePath = path && path !== cwd ? path : undefined
  const running = thread.status?.type === 'active'
  const retainedBy = state.selected?.id === id ? mainRetention : noRetention
  const blank = Boolean(thread.blank) && thread.status?.type === 'idle'
  // Codex 读取空白线程时可能返回当前时间。草稿只在创建时计入一次活动。
  const updatedAt = blank ? unixMillis(thread.createdAt) : threadActivityTime(thread, state.activityByThread)
  if (previous && previous.title === title && previous.parentId === address?.parentSessionId
    && previous.cwd === cwd && previous.workspaceId === workspaceId && previous.workspacePath === workspacePath && previous.running === running
    && previous.retainedBy === retainedBy && previous.blank === blank && previous.updatedAt === updatedAt) return previous
  return {
    id, title, displayTitle: title, cwd, running, retainedBy, blank, updatedAt,
    ...(workspaceId && { workspaceId }),
    ...(workspacePath && { workspacePath }),
    // DSH 面包屑沿摘要中的直接父级逐级向上查找。
    ...(address && { origin: 'subagent', parentId: address.parentSessionId }),
  }
}

function projectChildren({ childCatalogs = {}, childThreads }) {
  return Object.fromEntries(Object.entries(childCatalogs).map(([id, value]) => {
    const subagentCatalog = value.ids.map(childId => {
      const thread = childThreads[childId]
      const label = subagentPath(thread) || thread.agentNickname || thread.agentRole || thread.name
      return { id: childId, label, createdAt: unixMillis(thread.createdAt), mode: subagentAddress(thread)?.mode ?? 'unknown' }
    })
    return [id, { state: value.state, error: value.error, values: { subagentCatalog } }]
  }))
}

function projectWorkspaces({ threads, projects, workspacePaths, busy, error, workspaceCatalogReady }, byId, phase, previous) {
  const existing = new Map(previous?.items.map(row => [row.workspaceId, row]))
  const items = groupThreads(threads, projects, workspacePaths).flatMap(([key, group]) => {
    // 项目列表就绪前无法判断原归属是否已删除，过早回退到 cwd 会与已缓存的项目重复。
    if (busy && key.startsWith('directory:') && group.threads.every(thread => thread.projectId)) return []
    const path = group.roots[0]
    if (!path) return []
    return [reuseWorkspace(existing.get(key), {
      workspaceId: key, path,
      ...(group.roots.length > 1 && { roots: group.roots }),
      title: group.name,
      sessionIds: group.threads.map(thread => thread.id),
      ...workspaceTimes(group, key.startsWith('project:'), byId),
    })]
  }).sort(compareWorkspaces)
  const rows = reuseOrder(previous?.items, items)
  const archivedSessionIds = reuseOrder(previous?.archivedSessionIds,
    threads.filter(thread => thread.archived).map(thread => thread.id))
  const pinnedSessionIds = reuseOrder(previous?.pinnedSessionIds,
    threads.filter(thread => thread.section?.id === pinnedSectionId).map(thread => thread.id))
  const execSessionIds = reuseOrder(previous?.execSessionIds, threads.filter(thread => thread.source === 'exec').map(thread => thread.id))
  const state = error ? 'error' : busy ? 'loading' : 'idle'
  if (rows === previous?.items && archivedSessionIds === previous.archivedSessionIds && pinnedSessionIds === previous.pinnedSessionIds
    && execSessionIds === previous.execSessionIds && state === previous.state && workspaceCatalogReady === previous.workspaceCatalogReady
    && (error || null) === (previous.error?.message ?? null)) return previous
  return { items: rows, archivedSessionIds, pinnedSessionIds, execSessionIds, phase, state, workspaceCatalogReady, error: error ? remoteFailure(error) : null }
}

function affectsWorkspace(before, thread) {
  return before.projectId !== thread.projectId || before.cwd !== thread.cwd || before.source !== thread.source
    || before.archived !== thread.archived || before.blank !== thread.blank || before.section?.id !== thread.section?.id
    || (before.createdAt || before.updatedAt) !== (thread.createdAt || thread.updatedAt)
}

/** 只投影目录实际使用的字段。回执、阅读位置与审批状态各自有独立订阅。 */
export function projectCatalog(state, previous, projected) {
  const { projects, threads, selected, workspacePaths, busy, error, activityByThread, childThreads, childCatalogs } = state
  const prior = projected?.sessions
  const phase = busy || error ? 'pending' : 'ready'
  const childrenChanged = !previous || previous.childThreads !== childThreads || previous.childCatalogs !== childCatalogs
  let regroup = !previous || projects !== previous.projects || workspacePaths !== previous.workspacePaths
    || state.workspaceCatalogReady !== previous.workspaceCatalogReady
    || busy !== previous.busy || error !== previous.error || threads.length !== previous.threads.length
  if (!regroup && !childrenChanged && threads === previous.threads && selected?.id === previous.selected?.id
    && activityByThread === previous.activityByThread && state.newThreadIds === previous.newThreadIds) return projected

  const ids = threads === previous?.threads ? prior.ids : reuseOrder(prior?.ids, threads.map(thread => thread.id))
  // 只在成员变动时重建索引；普通更新保留无关行和全部已发布快照。
  const sameMembers = ids === prior?.ids && childThreads === previous.childThreads
  regroup ||= ids !== prior?.ids
  let byId = sameMembers ? prior.byId : {}
  function update(thread) {
    const old = prior?.byId[thread.id]
    const row = projectSummary(thread, state, old)
    if (byId === prior?.byId) {
      if (row === old) return
      byId = { ...byId }
    }
    byId[thread.id] = row
  }
  for (const [index, thread] of threads.entries()) {
    const before = previous?.threads[index]
    if (thread === before && workspacePaths === previous.workspacePaths
      && selected?.id !== thread.id && previous.selected?.id !== thread.id
      && activityByThread?.[thread.id] === previous.activityByThread?.[thread.id]) {
      // 追加或移除草稿需要新索引，位置和内容都没变的会话可以直接沿用摘要。
      if (!sameMembers) byId[thread.id] = prior.byId[thread.id]
      continue
    }
    update(thread)
    // 标题、运行状态和主视图选择都不影响工作区归属及排序。
    regroup ||= affectsWorkspace(before, thread) || prior.byId[thread.id].updatedAt !== byId[thread.id].updatedAt
  }
  for (const child of Object.values(childThreads ?? {})) update(child)
  const projectionsBySession = childrenChanged ? projectChildren(state) : prior.projectionsBySession
  const sessions = prior?.byId === byId && prior.phase === phase && prior.projectionsBySession === projectionsBySession
    ? prior : { ids, byId, phase, projectionsBySession }
  const workspaces = regroup ? projectWorkspaces(state, byId, phase, projected?.workspaces) : projected.workspaces
  return { sessions, workspaces }
}

/** 给 DSH 各层返回稳定的 snapshot 引用，以便 React 订阅使用。 */
export function observe(source, project) {
  let previous
  let value
  function getSnapshot() {
    const next = source.getSnapshot()
    if (next !== previous) {
      value = project(next, previous, value)
      previous = next
    }
    return value
  }
  return {
    getSnapshot,
    subscribe(listener) {
      let current = getSnapshot()
      return source.subscribe(() => {
        const next = getSnapshot()
        if (next === current) return
        current = next
        listener()
      })
    },
  }
}
