import { modelToolOwners } from '../../shared/model-call-tools.js'
import { cancelledToolId } from './tools.js'

function executionMode(tools) {
  if (tools.length < 2 || tools.some(({ startedAtMs: start, completedAtMs: end, status }) =>
    status === 'inProgress' || !Number.isFinite(start) || !Number.isFinite(end) || end <= start)) return
  // 原生顺序可能按完成时间排列。全部区间有公共交集才称为并行。
  let firstEnd = Infinity
  let lastEnd = -Infinity
  let overlap = false
  const ordered = tools.toSorted((a, b) => a.startedAtMs - b.startedAtMs)
  for (const { startedAtMs, completedAtMs } of ordered) {
    if (startedAtMs < lastEnd) overlap = true
    firstEnd = Math.min(firstEnd, completedAtMs)
    lastEnd = Math.max(lastEnd, completedAtMs)
  }
  return !overlap ? 'serial' : ordered.at(-1).startedAtMs < firstEnd ? 'parallel' : 'mixed'
}

/** 仅为当前已加载的消息和工具分配标题。分页改变可见的首项，不改变原生响应编号。 */
export function modelCallHeaders(calls, turn, previous, cancelled, sent) {
  const { items } = turn
  const owners = modelToolOwners(calls, items, turn.status === 'inProgress')
  const groups = new Map()
  let last
  for (const item of items) {
    if (item.type === 'reasoning') continue
    // 只有投影为发送工具的交互才承接调用标题，启动、完成等状态行继续独立展示。
    if (item.type === 'subAgentActivity' && !(item.kind === 'interacted' && sent?.[item.id])) continue
    const call = owners.get(item.id)
    if (call) {
      const group = groups.get(call) ?? { tools: [], anchors: [] }
      group.tools.push(item)
      // 若后台结果和其他响应交错，回到原组时重标同一个编号，不移动原生条目。
      if (call !== last) group.anchors.push(item.id)
      groups.set(call, group)
    }
    last = call
  }
  for (const { id } of cancelled ?? []) {
    const call = owners.get(id)
    if (call && !groups.has(call)) groups.set(call, { tools: [], anchors: [cancelledToolId(id)] })
  }
  const headers = new Map()
  for (const call of calls) {
    const group = groups.get(call)
    if (!group && !call.messageId) continue
    const number = call.index + 1
    const { reasoningTokens } = call
    const mode = group && executionMode(group.tools)
    const detail = call.usage || call.executions || call.truncated || call.model || call.turnModel || call.effort
      || call.reasoningSpans || call.replySpans || call.contentTokens != null || call.compaction ? call : undefined
    for (const id of group?.anchors ?? [call.messageId]) {
      const old = previous?.get(id)
      headers.set(id, old?.number === number && old.reasoningTokens === reasoningTokens && old.mode === mode && old.detail === detail
        ? old : { number, reasoningTokens, mode, ...(detail && { detail }) })
    }
  }
  return previous?.size === headers.size && [...headers].every(([id, value]) => previous.get(id) === value) ? previous : headers
}
