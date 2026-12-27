export { weeklyCall, weeklyTurn } from '../../shared/weekly-usage.js'

/** 继承用量只参与核对原生累计。周额度始终只加总有明细的调用。 */
export function weeklyTotal(stats, usage) {
  // 各线程分别核对原生累计后才汇总，合计不能再用主线程的基线核对。
  if (stats?.agents) return stats.weekly
  if (!stats?.weeklySum || stats.weeklyMissing) return
  const inherited = stats.inheritedUsage
  if (usage && (usage.totalTokens !== stats.weeklyTokens + (inherited?.totalTokens ?? 0)
    || usage.cacheReadTokens !== stats.weeklyCached + (inherited?.cacheReadTokens ?? 0)
    || usage.outputTokens !== stats.weeklyOutput + (inherited?.outputTokens ?? 0))) return
  return stats.weeklySum
}

export function formatWeekly(value, fixed = false) {
  if (value == null) return
  return value < 0.001 ? '<0.001%' : '≈' + (fixed ? value.toFixed(3) : Number(value.toFixed(3))) + '%'
}
