import { directoryTitle } from './api.js'

export function workspaceProjectId(workspaceId) {
  return workspaceId?.startsWith('project:') ? workspaceId.slice('project:'.length) : undefined
}

/** 同一聚合行可能同时含有 Codex 项目和目录分组，工作区操作优先使用项目及其真实根路径。 */
export function codexWorkspaceMember(members) {
  const rows = members.filter(member => member.sourceId === 'codex' && !member.implicit)
  return rows.find(member => workspaceProjectId(member.nativeId)) ?? rows[0]
}

export function threadTitle(thread) {
  return thread.name || thread.preview || thread.id
}

/** 顺序相同的目录成员沿用原数组，避免 DSH 重新计算排序和折叠状态。 */
export function reuseOrder(previous, next) {
  return previous?.length === next.length && next.every((id, i) => previous[i] === id) ? previous : next
}

/** 原生和聚合工作区都可能携带来源扩展字段，只有所有字段都相同才能保留整行。 */
export function reuseWorkspace(previous, row) {
  if (!previous) return row
  row.sessionIds = reuseOrder(previous.sessionIds, row.sessionIds)
  if (row.roots) row.roots = reuseOrder(previous.roots, row.roots)
  if (row.workspaceAliases) row.workspaceAliases = reuseOrder(previous.workspaceAliases, row.workspaceAliases)
  const keys = Object.keys(row)
  return keys.length === Object.keys(previous).length && keys.every(key => row[key] === previous[key]) ? previous : row
}

/** 生成供两套工作区视图消费的同一目录投影，保留原生线程对象。 */
export function groupThreads(threads, projects, workspacePaths = {}) {
  const groups = new Map(projects.map(project => {
    const roots = project.roots.map(root => workspacePaths[root.path] ?? root.path)
    return [`project:${project.id}`, {
      name: project.name,
      location: roots.join(' · '),
      roots,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      threads: [],
    }]
  }))

  for (const thread of threads) {
    const project = groups.get(`project:${thread.projectId}`)
    if (project) {
      project.threads.push(thread)
      continue
    }
    const directory = workspacePaths[thread.cwd] ?? thread.cwd
    const key = `directory:${directory ?? ''}`
    if (!groups.has(key)) {
      const name = directory ? directoryTitle(directory) : '未指定工作目录'
      groups.set(key, { name, location: directory || name, roots: directory ? [directory] : [], threads: [] })
    }
    groups.get(key).threads.push(thread)
  }
  return [...groups.entries()]
}
