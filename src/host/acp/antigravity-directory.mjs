import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { watchNativeFiles } from '../history-watch.mjs'

/** Hub 和 ACP 共用同一个原生会话库。cli_dir_name 只影响日志及 CLI 设置。 */
export function antigravityDirectories(args, env, acp = false) {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  let gemini = join(home, '.gemini')
  let app = 'antigravity-cli'
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break
    const flag = /^--(gemini[-_]dir|app[-_]data[-_]dir)(?:=(.*))?$/.exec(args[i])
    if (!flag) continue
    const value = flag[2] ?? args[++i]
    if (!value) return
    if (flag[1].startsWith('app')) app = value
    else if (isAbsolute(value)) gemini = value
    // ACP 一直按官方客户端的默认目录回退。独立订阅不能在路径不明确时读另一个库。
    else if (!acp && value !== '.gemini') return
  }
  return { gemini, app, home: join(gemini, app) }
}

export function runningSummary(row) {
  return !row?.killed && (Boolean(row?.not_fully_idle) || row?.status === 'CASCADE_RUN_STATUS_RUNNING')
}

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

// 嵌入模式仍兼容没有原始摘要的旧库。独立侧栏需要额外核实归档和隐藏标记。
export function mainSummaries(home, withMetadata = false) {
  using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
  const extra = withMetadata ? ', project_id, step_count, raw_summary, nesting_depth, app_data_dir, title AS native_title' : ''
  return db.prepare(`SELECT conversation_id, coalesce(nullif(title, ''), preview) AS title,
    workspace_uris, status, not_fully_idle, killed, last_modified_time${extra}
    FROM conversation_summaries WHERE coalesce(parent_conversation_id, '') = ''`).all()
}

/** 目录项事件只提示重新核对。一次 SQLite 提交可能同时更新数据库和 WAL。 */
export function watchSummaryFiles(home, signal, notify, onError, extra = []) {
  const path = join(home, 'conversation_summaries.db')
  let timer
  const watching = watchNativeFiles([path, path + '-wal', ...extra], () => {
    timer ??= setTimeout(() => {
      timer = undefined
      notify()
    }, 100)
  }, signal, onError)
  if (watching) signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return watching
}
