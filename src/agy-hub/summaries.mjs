import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import protobuf from 'protobufjs'
import { mainSummaries, webConversation } from '../host/acp/antigravity-directory.mjs'

// 只解码 agy 1.6.1 的目录字段。与官方 CascadeTrajectorySummary、侧栏的根会话
// 过滤条件核对，不能仅凭 SQL 中的 parent_conversation_id 判断能否展示。
const { root } = protobuf.parse(`
syntax = "proto3";
message Summary {
  Time created = 7; Time lastInput = 10; Annotations annotations = 15; Metadata metadata = 17;
  uint32 source = 20; uint32 type = 22; bool cloud = 27; bool offlineRemote = 33;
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

function visible({ source, type, cloud, offlineRemote, metadata, annotations }) {
  if (cloud || offlineRemote || !metadata || metadata.parent || metadata.subagent || metadata.battleFork
    || metadata.source?.hidden || annotations?.archived || annotations?.coordinator) return false
  // 官方只把 UNSPECIFIED、JETBOX 和 CIDER 放入本地列表。排除侧问、提交标题和内部轨迹。
  if (![0, 18, 20].includes(source) || ![4, 17].includes(type)) return false
  const tags = annotations?.tags ?? []
  return !tags.includes('proactive_chat') && (!tags.includes('proactive') || tags.includes('proactive_acted'))
}

function millis(time) {
  if (time) return Number(time.seconds) * 1000 + Math.floor(time.nanos / 1e6)
}

export function metadataPath(home) {
  return join(home, 'cache', 'conversation_metadata.json')
}

// 新库可能还没有 CLI 缓存。原生摘要决定归属，缓存中明确标记的内部记录也必须排除。
function internalFlags(home) {
  try {
    return JSON.parse(readFileSync(metadataPath(home), 'utf8')).conversations
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export function readSidebar({ home, app }) {
  const flags = internalFlags(home)
  const rows = new Map()
  for (const row of mainSummaries(home, true)) {
    if (!row.step_count || row.nesting_depth || row.app_data_dir !== app || flags?.[row.conversation_id]?.is_internal
      || !row.raw_summary?.length) continue
    const info = webConversation(row)
    if (!info?.updatedAt) continue
    let raw
    try {
      raw = summary.decode(row.raw_summary)
    } catch {
      // 无法判断可见性的单条记录留给官方页面。
      continue
    }
    if (!visible(raw)) continue
    const a = raw.annotations
    rows.set(info.sessionId, {
      id: info.sessionId, title: info.title, preview: !row.native_title, running: info.running, modified: Date.parse(info.updatedAt),
      steps: row.step_count, project: row.project_id, workspaces: JSON.parse(row.workspace_uris),
      environment: raw.metadata.environment, type: raw.type, source: raw.source,
      created: millis(raw.created), lastInput: millis(raw.lastInput), viewed: millis(a?.viewed),
      pinned: a?.pinned, unread: a?.unread, group: a?.group,
    })
  }
  return rows
}
