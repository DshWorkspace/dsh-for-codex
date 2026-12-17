import { tokenUsage } from './rollout-usage.mjs'
import { recordToolResult } from './rollout-efficiency.mjs'
import { contextComposition } from './rollout-context.mjs'

/** 模型输出先于用量记录到达。只保留关联原生条目所需的标识和外层执行时间。 */
export function recordModelOutput(turn, item, timestamp) {
  if (!turn.id) return
  if (item.type === 'message' && item.role === 'assistant') {
    const response = turn.pendingResponse ??= {}
    response.messageId ??= item.id ?? null
    // 早到的轮询回执还可能属于带文字或其他工具的同一次响应。
    delete response.emptyPoll
  } else if (item?.type?.endsWith('_call')) {
    const id = item.call_id ?? item.id
    if (!id) return
    const response = turn.pendingResponse ??= {}
    response.tools ??= []
    const tool = { id }
    if (item.type === 'custom_tool_call' && item.name === 'exec') tool.start = Date.parse(timestamp)
    response.tools.push(tool)
    if (response.tools.length > 1) delete response.emptyPoll
    return response
  }
}

/** 仅有原生响应 ID 的记录可以编号。重复用量通知不能领走下一次响应的请求。 */
export function recordModelUsage(turn, value, timestamp) {
  if (!turn?.id) return
  const id = value.response_id
  if (!id) {
    turn.pendingResponse = undefined
    turn.lastModelInput = undefined
    return
  }
  const seen = turn.responseIds ??= new Set()
  if (seen.has(id)) return
  seen.add(id)
  const response = turn.pendingResponse ?? {}
  turn.pendingResponse = undefined
  const reasoning = value.usage?.reasoning_output_tokens
  if (Number.isSafeInteger(reasoning) && reasoning >= 0) response.reasoningTokens = reasoning
  const usage = tokenUsage(value.usage)
  if (usage) {
    const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = usage
    response.usage = { uncachedInputTokens, cacheReadTokens, outputTokens, ...(cacheWriteTokens && { cacheWriteTokens }) }
    // 统计页和上下文时间线共用响应落盘时间，不推算模型开始或解码时间。
    const time = Date.parse(timestamp)
    if (Number.isFinite(time)) response.time = time
    if (turn.timeline) response.context ??= contextComposition(turn.context)
    if (turn.lastModelInput != null) response.inputDelta = value.usage.input_tokens - turn.lastModelInput
  } else delete response.context
  turn.lastModelInput = usage && value.usage.input_tokens
  const calls = turn.modelCalls ??= []
  response.index = calls.length
  turn.callsFrom ??= response.index
  calls.push(response)
  return true
}

/** 外层执行结束后，按请求身份补全区间。只重发最早发生变化的响应及后缀。 */
export function completeModelExecution(turn, call, end, output) {
  const response = call.response
  const tool = response?.tools.find(tool => tool.id === call.id)
  if (!tool) return
  const changed = recordToolResult(response, call, output)
  if (Number.isFinite(tool.start) && Number.isFinite(end) && end >= tool.start) tool.end = end
  else if (!changed) return
  if (response.index == null) return
  turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, response.index)
  return true
}
