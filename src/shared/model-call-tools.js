// 这些原生条目可由 exec 在内部启动，条目 ID 独立于模型请求的 call_id。
export const nestedTools = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'imageView',
  'webSearch', 'imageGeneration', 'sleep', 'collabAgentToolCall'])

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

/** Host 统计与聊天标题按相同的 ID 和唯一启动区间归属工具。 */
export function modelToolOwners(calls, items, inProgress) {
  const owners = new Map()
  const windows = []
  for (const call of calls) {
    for (const { id, start, end } of call.tools ?? []) {
      owners.set(id, call)
      // 只在当前响应仍然有效时使用未闭合的区间，旧记录缺少返回不能无限延长。
      if (!Number.isFinite(start)) continue
      if (end != null) windows.push({ start, end, call })
      else if (inProgress && call === calls.at(-1)) windows.push({ start, end: Infinity, call })
    }
  }
  matchNestedTools(items, windows, owners)
  return owners
}
