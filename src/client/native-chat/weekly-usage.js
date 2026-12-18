/** 系数独立于调用序列下发。缺失的模型或套餐系数不能当作零消耗。 */
export function weeklyCall(call, rates) {
  if (!call?.weekly) return
  const [index, weight] = call.weekly
  const rate = rates?.[index]
  if (rate > 0) return weight * rate
}

export function weeklyTurn(turn, calls, rates) {
  const usage = turn.usage
  if (!usage || !calls?.length || calls.length !== turn.calls || !rates) return
  let sum = 0, input = 0, cached = 0, output = 0
  for (const call of calls) {
    const estimate = weeklyCall(call, rates)
    if (!call.usage || estimate == null) return
    sum += estimate
    input += call.usage.uncachedInputTokens + (call.usage.cacheWriteTokens ?? 0)
    cached += call.usage.cacheReadTokens
    output += call.usage.outputTokens
  }
  if (input === usage.uncachedInputTokens + usage.cacheWriteTokens && cached === usage.cacheReadTokens
    && output === usage.outputTokens) return sum
}

/** 分支的原生累计可能含有未逐次记录的继承用量，不能按当前模型补算。 */
export function weeklyTotal(stats, usage) {
  if (!stats?.weeklySum || stats.weeklyMissing) return
  if (usage && (usage.totalTokens !== stats.weeklyTokens || usage.cacheReadTokens !== stats.weeklyCached
    || usage.outputTokens !== stats.weeklyOutput)) return
  return stats.weeklySum
}

export function formatWeekly(value) {
  if (value == null) return
  return value < 0.001 ? '<0.001%' : '≈' + Number(value.toFixed(3)) + '%'
}
