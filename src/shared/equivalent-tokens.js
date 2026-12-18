// 以未缓存输入为单位。推理已包含在输出里，合计后再做显示舍入。
export function equivalentTokens(usage) {
  return usage.uncachedInputTokens + (usage.cacheWriteTokens ?? 0) + usage.cacheReadTokens / 20 + usage.outputTokens * 5
}
