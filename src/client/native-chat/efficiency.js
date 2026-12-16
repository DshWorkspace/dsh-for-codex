// 以未缓存输入为单位。推理已包含在输出里，合计后再做显示舍入。
export function equivalentTokens(usage) {
  return usage.uncachedInputTokens + (usage.cacheWriteTokens ?? 0) + usage.cacheReadTokens / 20 + usage.outputTokens * 5
}

export const reasoningLimit = 128
export const minimumRun = 3

/** 只在打开诊断时汇总，不借用已分页的聊天节点。缺少记录的调用不能当成零用量。 */
export function summarizeEfficiency(turns) {
  const totals = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  const fields = Object.keys(totals)
  const all = [], polls = [], truncated = [], reads = [], single = []
  let measured = 0, pollInput = 0, runs = 0, turn = 0
  for (const calls of turns) {
    turn++
    let length = 0
    for (const call of calls) {
      const { usage, reasoningTokens, executions, tools, emptyPoll } = call
      const row = { turn, call }
      all.push(row)
      if (usage) {
        measured++
        for (const key of fields) totals[key] += usage[key] ?? 0
      }
      if (emptyPoll) {
        polls.push(row)
        pollInput = usage && pollInput != null ? pollInput + usage.cacheReadTokens : undefined
      }
      if (call.truncated) truncated.push(row)
      if (call.repeatedReads?.length) reads.push(row)
      // 一次外层 exec 可以包含多个工具。只有可确认的单次执行参与连续性判断。
      length = tools?.length === 1 && executions === 1 && reasoningTokens != null && reasoningTokens <= reasoningLimit
        ? length + 1 : 0
      if (length === minimumRun) {
        runs++
        single.push(...all.slice(-minimumRun))
      } else if (length > minimumRun) single.push(row)
    }
  }
  return { totals, measured, pollInput, runs, all, polls, truncated, reads, single }
}
