import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { watchNativeFiles } from '../history-watch.mjs'

export function runningSummary(row) {
  return !row?.killed && (Boolean(row?.not_fully_idle) || row?.status === 'CASCADE_RUN_STATUS_RUNNING')
}

/** 目录只读关系和状态，不查询正文、预览或原始摘要。旧版缺少附加状态时仍能确认父级。 */
function children(home) {
  try {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(row => row.name))
    if (!columns.has('parent_conversation_id')) return []
    const fields = ['conversation_id', 'parent_conversation_id', 'agent_name', 'status', 'not_fully_idle',
      'killed', 'last_modified_time'].filter(field => columns.has(field))
    return db.prepare(`SELECT ${fields.join(',')} FROM conversation_summaries WHERE parent_conversation_id != ''`).all()
  } catch {
    // 原生摘要库可能尚未建立或正被替换，不能凭工具回执授予子会话的读取权限。
  }
}

// 直达子会话时父级正文尚未加载。仅在已确认的成员目录内取同一 ID 的显示角色。
async function readRole(home, child) {
  try {
    const path = join(home, 'brain', child.parentId, '.system_generated', 'subagents', child.sessionId + '.json')
    const { conversationId, subagentDescriptor } = JSON.parse(await readFile(path, 'utf8'))
    const role = subagentDescriptor?.role
    if (conversationId === child.sessionId && typeof role === 'string' && role) child.title = role
  } catch {
    // 旧历史或尚未落盘的描述保留摘要中的代理名。
  }
}

/** 从同一来源已知的根向下展开。即使 ACP 列表也返回子级，也只能沿已确认的父级进入目录。 */
export async function antigravitySessions(home, rows, records, cwd, previous) {
  const members = children(home)
  if (!members?.length) return rows
  const byParent = Map.groupBy(members, row => row.parent_conversation_id)
  const ids = new Set(members.map(row => row.conversation_id))
  const sessions = rows.filter(row => !ids.has(row.sessionId))
  const pending = new Map(sessions.map(row => [row.sessionId, row.cwd]))
  const roles = []
  for (const { info, created } of records.values()) {
    if (created && !ids.has(info.sessionId) && (cwd === undefined || info.cwd === cwd)) pending.set(info.sessionId, info.cwd)
  }
  // Map 迭代会继续访问新加入的后代。每个原生 ID 只入队一次。
  for (const [parentId, directory] of pending) {
    if (!/^[\w-]+$/u.test(parentId)) continue
    for (const row of byParent.get(parentId) ?? []) {
      const sessionId = row.conversation_id
      if (!/^[\w-]+$/u.test(sessionId) || pending.has(sessionId)) continue
      pending.set(sessionId, directory)
      const time = Date.parse(row.last_modified_time)
      const child = { sessionId, parentId, cwd: directory, title: row.agent_name || sessionId, running: runningSummary(row),
        ...(Number.isFinite(time) && { updatedAt: new Date(time).toISOString() }) }
      const known = previous.get(sessionId)
      if (known?.parentId === parentId && known.updatedAt === child.updatedAt) child.title = known.title
      else roles.push(readRole(home, child))
      sessions.push(child)
    }
  }
  await Promise.all(roles)
  return sessions
}

/** 每个 agy 连接共用一次目录监听。普通正文引起的时间戳变化不触发全量 ACP 分页。 */
export function watchAntigravitySubagents(home, signal, notify, includeRoots = false) {
  const path = join(home, 'conversation_summaries.db')
  const membership = () => children(home)?.map(row =>
    [row.conversation_id, row.parent_conversation_id, row.agent_name, runningSummary(row)])
  let previous = !includeRoots && membership()
  let timer
  watchNativeFiles([path, path + '-wal'], () => {
    timer ??= setTimeout(() => {
      timer = undefined
      if (includeRoots) return notify()
      const current = membership()
      if (!current || isDeepStrictEqual(current, previous)) return
      previous = current
      notify()
    }, 100)
  }, signal)
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
}
