import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { antigravityPaths } from './antigravity-history.mjs'
import { runningSummary } from './antigravity-subagents.mjs'
import { AcpHostError } from './errors.mjs'
import { openAcpTransport } from './transport.mjs'

// Hub 的本机目录只需要摘要。子会话仍由 antigravitySessions 从已校验的父会话展开。
export function webConversation(row) {
  if (!row || row.parent_conversation_id || !/^[\w-]+$/.test(row.conversation_id)) return
  let directories
  try {
    directories = JSON.parse(row.workspace_uris).map(uri => fileURLToPath(uri))
  } catch {
    return
  }
  const [cwd, ...additionalDirectories] = directories
  if (!cwd) return
  const time = Date.parse(row.last_modified_time)
  return {
    sessionId: row.conversation_id, cwd, title: row.title || row.preview || undefined, running: runningSummary(row),
    ...(additionalDirectories.length && { additionalDirectories }),
    ...(Number.isFinite(time) && { updatedAt: new Date(time).toISOString() }),
  }
}

export function webConversations(home, cwd) {
  const path = join(home, 'conversation_summaries.db')
  if (!existsSync(path)) return []
  try {
    using db = new DatabaseSync(path, { readOnly: true })
    // 与 agy 自己的 session/list 对齐。没有生成标题的记录使用原生短预览。
    const rows = db.prepare(`SELECT conversation_id, coalesce(nullif(title, ''), preview) AS title,
      workspace_uris, status, not_fully_idle, killed, last_modified_time
      FROM conversation_summaries WHERE coalesce(parent_conversation_id, '') = ''`).all()
    return rows.map(webConversation).filter(row => row && (!cwd || row.cwd === cwd))
  } catch {
    throw new AcpHostError('无法读取 Antigravity 本机会话目录，请核对 agy 版本及数据目录。', 503)
  }
}

/** 本机页面和索引只读原生记录。远程客户端和后台投递首次需要 ACP 时才握手。
 * 远程每个会话单独持有工作进程，close 后重新打开可读到 Hub 已追加的轮次。 */
export function openAntigravityWeb(subprocess, config, owner, notify, permission) {
  const paths = antigravityPaths(config)
  if (!paths) throw new AcpHostError('无法确定 Antigravity 数据目录。', 400)
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const local = Promise.resolve({ antigravity: true, sessionCapabilities: { list: {} } })
  let writer
  return {
    antigravityHome: paths.home, signal,
    catalog: cwd => webConversations(paths.home, cwd),
    get ready() { return writer?.ready ?? local },
    get agent() { return writer?.agent },
    mcpServers: capabilities => writer.mcpServers(capabilities),
    activate() {
      signal.throwIfAborted()
      if (!writer) {
        const args = config.args.includes('--process-per-session') ? config.args : [...config.args, '--process-per-session']
        writer = openAcpTransport(subprocess, { ...config, args }, signal, notify, permission)
        writer.signal.addEventListener('abort', () => lifetime.abort(writer.signal.reason), { once: true })
      }
      return writer.ready
    },
    close: reason => lifetime.abort(reason),
  }
}
