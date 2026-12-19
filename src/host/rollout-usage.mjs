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

/** 只接收按 response_id 去重的原生响应。分支会话的 thread 累计包含继承用量，不能归入首轮。 */
export function recordResponseUsage(turn, value, firstInFork) {
  const usage = tokenUsage(value.turn_token_usage)
  const total = tokenUsage(value.thread_token_usage)
  if (usage) turn.turnUsage = usage
  if (total) turn.threadUsage = total
  turn.stats = { ...turn.stats, calls: turn.modelCalls.length, ...(usage && { usage }) }
  // 只认分支起点的差额，后续缺失的调用不能算作继承用量。基线随首轮一起回退。
  if (firstInFork && total?.totalTokens > usage?.totalTokens) {
    const inherited = difference(total, usage)
    if (inherited) turn.stats.inheritedUsage = inherited
  }
}

/** 保留独立的快照基线供旧历史求差。压缩后 token_count 可能一直落后于原生响应累计。 */
export function recordTokenUsage(turn, info, previous) {
  const total = tokenUsage(info?.total_token_usage)
  if (!total || total.totalTokens === (previous?.totalTokens ?? 0)) return false
  turn.totalUsage = total
  if (turn.turnUsage) return true
  // 没有起始基线或恢复后计数器重置时，优先使用本次用量。
  const delta = previous ? difference(total, previous) ?? tokenUsage(info.last_token_usage)
    : tokenUsage(info.last_token_usage) ?? total
  if (!delta) return true
  const known = turn.stats?.usage
  const usage = { ...delta }
  if (known) {
    for (const key of Object.keys(usage)) {
      if (known[key] == null) delete usage[key]
      else usage[key] += known[key]
    }
  }
  const calls = turn.modelCalls?.length ?? (turn.stats?.calls ?? 0) + 1
  turn.stats = { ...turn.stats, calls, usage }
  return true
}

/** 首 Token 是整轮的第一次模型输出。中断、旧格式或无模型输出的轮次可以只有耗时。 */
export function recordTurnTiming(turn, value) {
  const { duration_ms: durationMs, time_to_first_token_ms: ttftMs } = value
  if (!count(durationMs) && !count(ttftMs)) return
  turn.stats = { ...turn.stats, ...(count(durationMs) && { durationMs }), ...(count(ttftMs) && { ttftMs }) }
}
