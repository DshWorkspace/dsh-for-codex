import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { directoryTitle } from '../api.js'
import { workspaceProjectId } from '../workspaces.js'

const unknownWorkspaceTime = new Date(0).toISOString()

/** 用同一个目录标识归组及迁移原有侧栏偏好。 */
export function aggregateDirectoryWorkspaceId(path) {
  return typeof path === 'string' && isAbsoluteWorkspacePath(path)
    ? `aggregate-directory:${JSON.stringify(path)}` : undefined
}

/** 把可见会话的新顺序放回原位置，保留暂未出现在任何目录中的会话。 */
export function preserveAbsentSessionOrder(previous, visible, listed) {
  const current = new Set(visible)
  const order = []
  let offset = 0
  for (const id of previous) {
    if (current.delete(id)) order.push(visible[offset++])
    else if (!listed.has(id)) order.push(id)
  }
  return [...order, ...visible.slice(offset)]
}

function compareIds(a, b) {
  return a === b ? 0 : a < b ? -1 : 1
}

function compareMembers(a, b) {
  return Number(b.member.registered) - Number(a.member.registered)
    || Number(Boolean(a.member.implicit)) - Number(Boolean(b.member.implicit))
    || Number(b.isBase) - Number(a.isBase)
    || compareIds(a.member.sourceId, b.member.sourceId)
    || compareIds(a.member.nativeId, b.member.nativeId)
}

/** 草稿摘要提供创建时间。聚合投影与缓存只统计未归档的主会话。 */
export function sessionActivity(summary, archived) {
  if (!summary || archived || summary.origin === 'side' || summary.origin === 'subagent'
    || !Number.isFinite(summary.updatedAt)) return 0
  return Math.max(0, new Date(summary.updatedAt).getTime() || 0)
}

function* workspaceRows(items, { ids, byId }) {
  for (const row of items) yield { row, implicit: false }
  if (!ids?.length) return

  const assigned = new Set()
  for (const { sessionIds } of items) for (const id of sessionIds) assigned.add(id)
  const directories = new Map()
  for (const id of ids) {
    const summary = byId[id]
    // 归档清单可能先于项目清单到达。已有原生归属时不能再按工作目录推断临时分组。
    if (assigned.has(id) || !summary?.cwd || summary.workspaceId != null
      || summary.parentId != null || summary.origin === 'subagent') continue
    const path = summary.cwd
    if (!isAbsoluteWorkspacePath(path)) continue
    if (!directories.has(path)) directories.set(path, [])
    directories.get(path).push(id)
  }
  for (const [path, sessionIds] of directories) {
    yield { row: { workspaceId: `aggregate-implicit:${JSON.stringify(path)}`, path, title: directoryTitle(path),
      sessionIds, createdAt: unknownWorkspaceTime, updatedAt: unknownWorkspaceTime }, implicit: true }
  }
}

function registeredDirectoryConflicts(entries) {
  const directorySources = new Map()
  const conflicts = new Set()
  for (const { directoryId, member } of entries) {
    if (!directoryId || !member.registered) continue
    if (!directorySources.has(directoryId)) directorySources.set(directoryId, new Set())
    const sources = directorySources.get(directoryId)
    if (sources.has(member.sourceId)) conflicts.add(directoryId)
    sources.add(member.sourceId)
  }
  return conflicts
}

function projectGroup(workspaceId, entries, sessionOwners) {
  let primary = entries[0]
  let named
  let registeredOrder = Infinity
  let activity = 0
  const sessionIds = []
  for (const entry of entries) {
    if (compareMembers(entry, primary) < 0) primary = entry
    if (entry.member.registered) {
      registeredOrder = Math.min(registeredOrder, entry.order)
      if (entry.row.title?.trim() && (!named || compareMembers(entry, named) < 0)) named = entry
    }
    for (const session of entry.sessions) {
      if (sessionOwners.get(session.id)?.session !== session) continue
      sessionIds.push(session.id)
      activity = Math.max(activity, session.activity)
    }
  }
  const { canonicalPath, member } = primary
  const row = {
    ...primary.row,
    workspaceId,
    path: canonicalPath,
    title: named?.row.title ?? (canonicalPath ? directoryTitle(canonicalPath) : primary.row.title),
    sessionIds,
    updatedAt: !activity && member.registered ? primary.row.updatedAt : new Date(activity).toISOString(),
  }
  return { group: { row, members: entries.map(entry => entry.member), primary: member }, registeredOrder, activity }
}

/** 合并同一执行环境的目录，同时保留每个后端的管理对象和会话归属。 */
export function projectAggregateWorkspaceGroups(sources, workspaceSnapshots, sessionSnapshots, confirmedPaths = {}) {
  const entries = []
  for (const [index, source] of sources.entries()) {
    const { items, archivedSessionIds } = workspaceSnapshots[index]
    const snapshot = sessionSnapshots[index]
    const { byId } = snapshot
    const archived = new Set(archivedSessionIds)
    for (const { row, implicit } of workspaceRows(items, snapshot)) {
      const { workspaceId: nativeId, path } = row
      const codexProject = source.id === 'codex' && workspaceProjectId(nativeId) !== undefined
      const registered = !implicit && (source.id === 'dsh' || codexProject || (source.kind === 'acp' && row.registered === true))
      const identity = Object.hasOwn(confirmedPaths, path) ? confirmedPaths[path] : undefined
      const canonicalPath = identity ?? path
      // 多根项目的首根仅用于显示，整个项目不能用这一个路径标识。
      const directoryId = codexProject && row.roots?.length > 1 ? undefined : aggregateDirectoryWorkspaceId(canonicalPath)
      const member = { sourceId: source.id, nativeId, displayId: source.workspaceId(nativeId), path, registered,
        ...(implicit && { implicit: true }) }
      const sessions = [...new Set(row.sessionIds)].map(id => {
        const summary = byId[id]
        return { id: source.sessionId(id), explicit: summary?.workspaceId === nativeId,
          activity: sessionActivity(summary, archived.has(id)) }
      })
      entries.push({ row, member, canonicalPath, directoryId, isBase: index === 0, order: entries.length, sessions })
    }
  }

  const conflicts = registeredDirectoryConflicts(entries)
  const groups = new Map()
  const sessionOwners = new Map()
  for (const entry of entries) {
    const { directoryId, member } = entry
    const workspaceId = (member.registered && conflicts.has(directoryId) ? undefined : directoryId) ?? member.displayId
    if (!groups.has(workspaceId)) groups.set(workspaceId, [])
    groups.get(workspaceId).push(entry)

    // 同一会话只能显示在一行。明确归属优先，其次沿用原生登记项的成员关系。
    for (const session of entry.sessions) {
      const owner = sessionOwners.get(session.id)
      if (!owner || (session.explicit === owner.session.explicit
        ? compareMembers(entry, owner.entry) < 0 : session.explicit)) {
        sessionOwners.set(session.id, { entry, session })
      }
    }
  }

  return Array.from(groups, ([id, members]) => projectGroup(id, members, sessionOwners))
    .sort((a, b) => a.registeredOrder - b.registeredOrder || b.activity - a.activity
      || compareIds(a.group.row.workspaceId, b.group.row.workspaceId))
    .map(({ group }) => group)
}

/** 将各页行 ID 对应到同一个偏好。多根和冲突项目只能共享所属项目的身份。 */
export function workspacePreferenceKeys(groups, mode, confirmedPaths = {}) {
  const keys = new Map()
  const key = (page, id) => JSON.stringify([page, id])
  for (const { row, members, primary } of groups) {
    const directory = aggregateDirectoryWorkspaceId(row.path)
    const grouped = row.workspaceId === directory
    const sourceKey = member => key(member.sourceId, member.nativeId)
    // ACP 独立页保留原行 ID，只用已核对的真实路径确定共享身份。
    const canonical = aggregateDirectoryWorkspaceId(confirmedPaths[row.path]) ?? directory
    const workspaceId = grouped ? key('aggregate', canonical) : sourceKey(primary)
    const aliases = new Set([key(mode, row.workspaceId)])
    for (const member of members) {
      const pathId = aggregateDirectoryWorkspaceId(member.path)
      if (member.sourceId === 'dsh' || member.sourceId === 'codex') {
        if (!member.implicit) aliases.add(sourceKey(member))
      } else {
        // 独立 ACP 页也用聚合控制器，保存的是目录 ID。
        aliases.add(key('acp:' + member.sourceId, pathId ?? member.displayId))
      }
      if (grouped && pathId) aliases.add(key('aggregate', pathId))
    }
    aliases.delete(workspaceId)
    const identity = { workspaceId, workspaceAliases: [...aliases] }
    if (mode === 'dsh' || mode === 'codex') {
      for (const member of members) keys.set(member.nativeId, identity)
    } else keys.set(row.workspaceId, identity)
  }
  return keys
}
