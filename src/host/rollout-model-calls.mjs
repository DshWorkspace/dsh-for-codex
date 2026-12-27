import { tokenUsage } from './rollout-usage.mjs'
import { recordToolResult } from './rollout-efficiency.mjs'
import { contextComposition } from './rollout-context.mjs'

// 完成事件提供测量值，模型输出提供所属响应。两者按 ID 配对，任意一侧都能先到。
// 配对后只留去重标记，避免重放旧条目时为下一次响应创建错误的消息锚点。
function pairOutput(turn, id, measurement) {
  const items = turn.outputItems ??= new Map()
  const previous = items.get(id)
  if (previous === null || (measurement ? previous?.measurement : previous?.response)) return
  const response = measurement ? previous?.response : pendingResponse(turn)
  if (!previous) {
    items.set(id, { response, measurement })
    return response
  }
  items.set(id, null)
  const { phase, span, tokens } = measurement ?? previous.measurement
  if (span) (response[phase] ??= []).push(span)
  if (tokens != null) response.contentTokens = (response.contentTokens ?? 0) + tokens
  return response
}

/** 独立异步消息不属于模型的本次输出。缺计时仍可保留原生正文计数。 */
export function recordOutputMeasurement(turn, event) {
  const { item, started_at_ms: startedAt, completed_at_ms: endedAt, content_token_count: count } = event
  if (!turn?.id || !item?.id || item.delivery === 'async') return
  const reply = item.type === 'AgentMessage'
  if (!reply && item.type !== 'Reasoning') return
  const span = Number.isSafeInteger(startedAt) && Number.isSafeInteger(endedAt) && startedAt >= 0 && endedAt >= startedAt
    ? { startedAt, endedAt } : undefined
  const tokens = reply && Number.isSafeInteger(count) && count >= 0 ? count : undefined
  if (!span && tokens == null) return
  const response = pairOutput(turn, item.id, { phase: reply ? 'replySpans' : 'reasoningSpans', span, tokens })
  if (response?.index == null) return
  turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, response.index)
  return true
}

// 在第一个输出处固定配置，避免生成后才写入的变更改写当前响应。
function pendingResponse(turn) {
  if (!turn.pendingResponse) {
    const { model, effort } = turn.environment ?? {}
    turn.pendingResponse = { ...(model && { turnModel: model }), ...(effort && { effort }) }
  }
  return turn.pendingResponse
}

/** 模型输出先于用量记录到达。推理和文字只关联读数，不保存正文。 */
export function recordModelOutput(turn, item, timestamp) {
  if (!turn.id) return
  if (item.type === 'reasoning' && item.id) {
    pairOutput(turn, item.id)
  } else if (item.type === 'message' && item.role === 'assistant') {
    const response = item.id ? pairOutput(turn, item.id) : pendingResponse(turn)
    if (!response) return
    response.messageId ??= item.id ?? null
    // 早到的轮询回执还可能属于带文字或其他工具的同一次响应。
    delete response.emptyPoll
  } else if (item?.type?.endsWith('_call')) {
    const id = item.call_id ?? item.id
    if (!id) return
    const response = pendingResponse(turn)
    response.tools ??= []
    const tool = { id }
    if (item.type === 'custom_tool_call' && item.name === 'exec') tool.start = Date.parse(timestamp)
    response.tools.push(tool)
    if (response.tools.length > 1) delete response.emptyPoll
    return response
  }
}

/** 仅有原生响应 ID 的记录可以编号。重复用量通知不能领走下一次响应的请求。 */
export function recordModelUsage(turn, value, timestamp, usageOnly = false) {
  if (!turn?.id) return
  const id = value.response_id
  const seen = turn.responseIds ??= new Set()
  if (seen.has(id)) return
  turn.pendingCompaction = undefined
  turn.lastResponseId = id
  if (!id) {
    turn.pendingResponse = undefined
    turn.lastModelInput = undefined
    return
  }
  seen.add(id)
  const response = pendingResponse(turn)
  turn.pendingResponse = undefined
  if (typeof value.model === 'string' && value.model) {
    response.model = value.model
    delete response.turnModel
  }
  const reasoning = value.usage?.reasoning_output_tokens
  if (Number.isSafeInteger(reasoning) && reasoning >= 0) response.reasoningTokens = reasoning
  const usage = tokenUsage(value.usage)
  if (usage) {
    const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = usage
    response.usage = usageOnly ? usage : { uncachedInputTokens, cacheReadTokens, outputTokens, ...(cacheWriteTokens && { cacheWriteTokens }) }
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

/** 压缩请求的输入包含额外指令。前后大小只取原生上下文快照，不从请求用量反推。 */
export function recordCompaction(turn, id, before) {
  const call = turn.modelCalls?.at(-1)
  if (call?.compaction && id && turn.lastResponseId === id) return
  // 新窗口尚未报告大小时，下一次压缩不能再沿用旧窗口的读数。
  turn.contextTokens = null
  turn.pendingCompaction = undefined
  if (!id || !call || turn.lastResponseId !== id) return
  call.compaction = before == null ? {} : { before }
  turn.pendingCompaction = call
  turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, call.index)
  return true
}

export function recordContextSize(turn, last) {
  const total = last?.total_tokens
  if (!Number.isSafeInteger(total) || total < 0) return
  turn.contextTokens = total
  const call = turn.pendingCompaction
  turn.pendingCompaction = undefined
  // 压缩重估只包含总量。下一个正常请求的输入不能当作压缩后的剩余大小。
  if (!call || last.input_tokens !== 0 || last.output_tokens !== 0) return
  call.compaction.after = total
  turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, call.index)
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
