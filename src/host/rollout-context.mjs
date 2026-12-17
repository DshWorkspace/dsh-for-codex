import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'

// 图片和音频由模型定价。不能把 data URL、加密内容或附件元数据当作正文。
function textTokens(role, value) {
  const blocks = []
  if (typeof value === 'string') blocks.push({ type: 'text', text: value })
  else if (Array.isArray(value)) {
    for (const part of value) {
      if (typeof part?.text === 'string') blocks.push({ type: 'text', text: part.text })
    }
  }
  return blocks.length ? estimateMessage({ role, content: blocks }) : 0
}

/** 只计模型历史项。session_meta 中的指令和 event_msg 中的消息可能是同一内容的副本。 */
export function recordContextItem(context, item) {
  let tokens
  let category
  switch (item?.type) {
    case 'additional_tools':
    case 'tool_search_output':
      if (Array.isArray(item.tools)) context.toolsTokens = (context.toolsTokens ?? 0) + estimateToolsTokens(item)
      return
    case 'message':
      if (item.role === 'developer' || item.role === 'system') {
        context.systemTokens = (context.systemTokens ?? 0) + textTokens('system', item.content)
        return
      }
      category = item.role === 'assistant' ? 'assistant' : 'user'
      tokens = textTokens(item.role, item.content)
      break
    case 'agent_message':
      category = 'assistant'
      tokens = textTokens('assistant', item.content)
      break
    case 'function_call':
    case 'custom_tool_call': {
      const input = item.arguments ?? item.input
      if (typeof input !== 'string' || typeof item.name !== 'string') return
      tokens = estimateMessage({ role: 'assistant', content: [{ type: 'tool-call', name: item.name, arguments: input }] })
      category = 'assistant'
      context.assistantCallTokens = (context.assistantCallTokens ?? 0) + tokens
      break
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      category = 'tool'
      tokens = textTokens('tool', item.output)
      break
    case 'compaction':
    case 'context_compaction':
      // Codex 的 estimate_compaction_content_length 先折算回放缓存，再按每 Token 四字节估计。
      if (typeof item.encrypted_content !== 'string') return
      category = 'inject'
      tokens = Math.ceil(item.encrypted_content.length / 12)
      break
    default:
      return
  }
  context[category] = (context[category] ?? 0) + tokens
}

/** 原生面板和逐次请求使用同一份计数。保留旧记录中缺项与确认为零的区别。 */
export function contextBreakdown(context) {
  if (!context?.systemTokens || context.toolsTokens == null) return
  const { systemTokens, toolsTokens, user, assistant, tool, inject } = context
  if (user == null && assistant == null && tool == null && inject == null) return
  return { systemTokens, toolsTokens, messageTokens: (user ?? 0) + (assistant ?? 0) + (tool ?? 0) + (inject ?? 0) }
}

/** 创建调用发出时的数值快照，后续的助手输出和工具返回只进入下一次输入。 */
export function contextComposition(context) {
  const { systemTokens: system = 0, toolsTokens: tools = 0, user = 0, assistant = 0, tool = 0, inject = 0,
    assistantCallTokens = 0 } = context
  return { system, tools, user, assistant, tool, inject, assistantCallTokens }
}

/** 压缩历史使用模型输入 ID，聊天气泡使用 UserMessage ID。只接受同一轮内正文吻合的关联。 */
export function matchUserMessage(turn, message) {
  const input = turn.lastUserInput
  if (!input) return
  turn.lastUserInput = undefined
  const parts = message.content?.filter(part => part.type === 'text')
  if (parts?.length && parts.length === input.parts.length && parts.every((part, i) => part.text === input.parts[i].text)) {
    turn.userMessageIds ??= new Map()
    turn.userMessageIds.set(input.id, message.id)
  }
}

/** 只公布替换历史中可定位到聊天的标识。指令、工具定义和加密摘要都没有可展示的正文。 */
export function retainedMessages(turns, history) {
  const ids = new Map()
  for (const turn of turns) {
    for (const [id, message] of turn.userMessageIds ?? []) ids.set(id, message)
  }
  const retained = []
  for (const item of history) {
    if (item.type === 'message' && item.id && (item.role === 'user' || item.role === 'assistant')) {
      retained.push(ids.get(item.id) ?? item.id)
    } else if (item.call_id && (item.type === 'function_call_output' || item.type === 'custom_tool_call_output')) {
      retained.push(item.call_id)
    }
  }
  return retained
}
