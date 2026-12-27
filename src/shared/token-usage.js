// 可选项只在两份记录都提供时合并。累计计数器重置后不能把负差值记入当前轮。
export function combineUsage(left, right, sign = 1) {
  if (!left || !right) return left ?? right
  const result = {}
  for (const [key, value] of Object.entries(left)) {
    if (right[key] == null) continue
    const next = value + sign * right[key]
    if (next < 0) return
    result[key] = next
  }
  result.uncachedInputTokens = result.totalTokens - result.outputTokens - (result.cacheReadTokens ?? 0) - (result.cacheWriteTokens ?? 0)
  if (result.uncachedInputTokens >= 0) return result
}
