import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeAntigravitySummary, mainSummaries, webConversation } from '../host/acp/antigravity-directory.mjs'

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
    const raw = decodeAntigravitySummary(row)
    if (!raw || !visible(raw)) continue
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
