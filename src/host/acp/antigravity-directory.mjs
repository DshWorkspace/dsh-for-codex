import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'
import { watchNativeFiles } from '../history-watch.mjs'

// 只解码 agy 1.6.1 的目录字段。与官方 CascadeTrajectorySummary、侧栏的根会话
// 过滤条件核对，不能仅凭 SQL 中的 parent_conversation_id 判断能否展示。
const { root } = protobuf.parse(`
syntax = "proto3";
message Summary {
  Time created = 7; Time lastInput = 10; Annotations annotations = 15; Metadata metadata = 17;
  string forkedFromId = 24; uint32 source = 20; uint32 type = 22; bool cloud = 27; bool offlineRemote = 33;
}
message Time { int64 seconds = 1; int32 nanos = 2; }
message Marker {}
message Annotations {
  repeated string tags = 3; bool archived = 4; Time viewed = 7; bool unread = 8;
  bool pinned = 12; string group = 15; Marker coordinator = 20;
}
message Metadata {
  string parent = 5; Marker subagent = 8; Source source = 12; bool battleFork = 16;
  string environment = 19;
}
message Source { bool hidden = 3; }
`)
const summary = root.lookupType('Summary')

/** 旧版摘要可能缺少原文。未知格式不作为分叉或可见性的依据。 */
export function decodeAntigravitySummary(row) {
  if (!row?.raw_summary?.length) return
  try { return summary.decode(row.raw_summary) } catch { return }
}

// 与目录 last_modified_time 的毫秒精度对齐，不向上取整跨过下一次活动。
export function summaryMillis(time) {
  if (time) return Number(time.seconds) * 1000 + Math.floor(time.nanos / 1e6)
}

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
export function webConversation(row, raw = decodeAntigravitySummary(row)) {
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
  const running = runningSummary(row)
  // 原生查看只确认当时的活动。不能把较晚的查看时间当成下一轮的已读上限。
  const read = !running && !raw?.annotations?.unread && summaryMillis(raw?.annotations?.viewed) >= time
  return {
    sessionId: row.conversation_id, cwd, title: row.title || row.preview || undefined, running,
    ...(read && { readThrough: time }),
    ...(additionalDirectories.length && { additionalDirectories }),
    ...(Number.isFinite(time) && { updatedAt: new Date(time).toISOString() }),
  }
}

// 嵌入模式仍兼容没有原始摘要的旧库。独立侧栏需要额外核实归档和隐藏标记。
export function mainSummaries(home, withMetadata = false) {
  using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
  const extra = withMetadata ? ', project_id, step_count, raw_summary, nesting_depth, app_data_dir, title AS native_title'
    : db.prepare('PRAGMA table_info(conversation_summaries)').all().some(column => column.name === 'raw_summary') ? ', raw_summary' : ''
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
