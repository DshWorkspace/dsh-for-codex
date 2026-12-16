const count = value => Number.isSafeInteger(value) && value >= 0

// Codex 的输入包含缓存，输出包含推理。DSH 将输入拆成三个互斥的计数。
export function tokenUsage(value) {
  if (!value) return
  const { input_tokens: input, cached_input_tokens: cacheReadTokens, cache_write_input_tokens: cacheWriteTokens = 0,
    output_tokens: outputTokens, reasoning_output_tokens: reasoningTokens } = value
  const uncachedInputTokens = input - cacheReadTokens - cacheWriteTokens
  if (![input, cacheReadTokens, cacheWriteTokens, uncachedInputTokens, outputTokens].every(count)) return
  return { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens: input + outputTokens,
    ...(count(reasoningTokens) && { reasoningTokens }) }
}

function difference(total, previous) {
  const usage = {}
  for (const [key, value] of Object.entries(total)) {
    if (previous && previous[key] === undefined) continue
    usage[key] = value - (previous?.[key] ?? 0)
    if (usage[key] < 0) return
  }
  return usage
}

/** 按原生累计快照计量，返回累计值是否变化。额度广播可能重复携带上一条用量。 */
export function recordTokenUsage(turn, info, previous) {
  const total = tokenUsage(info?.total_token_usage)
  if (!total || total.totalTokens === (previous?.totalTokens ?? 0)) return false
  // 旧历史恢复后计数器可能从头开始。只把本次已确认的用量计入当前轮。
  const delta = difference(total, previous) ?? tokenUsage(info.last_token_usage)
  turn.totalUsage = total
  if (!delta) return true
  const known = turn.stats?.usage
  const usage = { ...delta }
  if (known) {
    for (const key of Object.keys(usage)) {
      if (known[key] == null) delete usage[key]
      else usage[key] += known[key]
    }
  }
  turn.stats = { ...turn.stats, calls: (turn.stats?.calls ?? 0) + 1, usage }
  return true
}

/** 首 Token 是整轮的第一次模型输出。中断、旧格式或无模型输出的轮次可以只有耗时。 */
export function recordTurnTiming(turn, value) {
  const { duration_ms: durationMs, time_to_first_token_ms: ttftMs } = value
  if (!count(durationMs) && !count(ttftMs)) return
  turn.stats = { ...turn.stats, ...(count(durationMs) && { durationMs }), ...(count(ttftMs) && { ttftMs }) }
}
