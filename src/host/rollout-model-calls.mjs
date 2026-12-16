/** 模型输出先于用量记录到达。只保留关联原生条目所需的标识和外层执行时间。 */
export function recordModelOutput(turn, item, timestamp) {
  if (!turn.id) return
  if (item.type === 'message' && item.role === 'assistant' && item.id) {
    const response = turn.pendingResponse ??= {}
    response.messageId ??= item.id
  } else if (item?.type?.endsWith('_call')) {
    const id = item.call_id ?? item.id
    if (!id) return
    const response = turn.pendingResponse ??= {}
    response.tools ??= []
    const tool = { id }
    if (item.type === 'custom_tool_call' && item.name === 'exec') tool.start = Date.parse(timestamp)
    response.tools.push(tool)
    return response
  }
}

/** 仅有原生响应 ID 的记录可以编号。重复用量通知不能领走下一次响应的请求。 */
export function recordModelUsage(turn, value) {
  if (!turn?.id) return
  const id = value.response_id
  if (!id) {
    turn.pendingResponse = undefined
    return
  }
  const seen = turn.responseIds ??= new Set()
  if (seen.has(id)) return
  seen.add(id)
  const response = turn.pendingResponse ?? {}
  turn.pendingResponse = undefined
  const reasoning = value.usage?.reasoning_output_tokens
  if (Number.isSafeInteger(reasoning) && reasoning >= 0) response.reasoningTokens = reasoning
  const calls = turn.modelCalls ??= []
  response.index = calls.length
  turn.callsFrom ??= response.index
  calls.push(response)
  return true
}

/** 外层执行结束后，按请求身份补全区间。只重发最早发生变化的响应及后缀。 */
export function completeModelExecution(turn, call, end) {
  const response = call.response
  const tool = response?.tools.find(tool => tool.id === call.id)
  if (!Number.isFinite(tool?.start) || !Number.isFinite(end) || end < tool.start) return
  tool.end = end
  if (response.index == null) return
  turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, response.index)
  return true
}
