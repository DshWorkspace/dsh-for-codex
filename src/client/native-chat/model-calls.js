import { cancelledToolId } from './tools.js'

// 这些原生条目可由 exec 在内部启动，条目 ID 独立于模型请求的 call_id。
const nestedTools = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'imageView',
  'webSearch', 'imageGeneration', 'sleep', 'collabAgentToolCall'])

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

function matchNestedTools(items, windows, owners) {
  if (!windows.length) return
  // 按启动时间扫描外层请求。后台进程可能跨过其他模型响应，不能拿完成时间找所属请求。
  const nested = items.filter(item => nestedTools.has(item.type) && !owners.has(item.id)
    && Number.isFinite(item.startedAtMs)).sort((a, b) => a.startedAtMs - b.startedAtMs)
  windows.sort((a, b) => a.start - b.start)
  let next = 0
  const active = new Set()
  for (const item of nested) {
    while (next < windows.length && windows[next].start <= item.startedAtMs) active.add(windows[next++])
    const candidates = new Set()
    for (const window of active) {
      if (window.end < item.startedAtMs) active.delete(window)
      else candidates.add(window.call)
    }
    if (candidates.size === 1) owners.set(item.id, candidates.values().next().value)
  }
}

/** 仅为当前已加载的消息和工具分配标题。分页改变可见的首项，不改变原生响应编号。 */
export function modelCallHeaders(calls, turn, previous, cancelled) {
  const { items } = turn
  const owners = new Map()
  const windows = []
  for (const call of calls) {
    for (const { id, start, end } of call.tools ?? []) {
      owners.set(id, call)
      // 只在当前响应仍然有效时使用未闭合的区间，旧记录缺少返回不能无限延长。
      if (!Number.isFinite(start)) continue
      if (end != null) windows.push({ start, end, call })
      else if (turn.status === 'inProgress' && call === calls.at(-1)) windows.push({ start, end: Infinity, call })
    }
  }
  matchNestedTools(items, windows, owners)
  const groups = new Map()
  let last
  for (const item of items) {
    if (item.type === 'subAgentActivity' || item.type === 'reasoning') continue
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
    for (const id of group?.anchors ?? [call.messageId]) {
      const old = previous?.get(id)
      headers.set(id, old?.number === number && old.reasoningTokens === reasoningTokens && old.mode === mode
        ? old : { number, reasoningTokens, mode })
    }
  }
  return previous?.size === headers.size && [...headers].every(([id, value]) => previous.get(id) === value) ? previous : headers
}
