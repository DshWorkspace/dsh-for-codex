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
      tokens = textTokens(item.role, item.content)
      break
    case 'agent_message':
      tokens = textTokens('assistant', item.content)
      break
    case 'function_call':
    case 'custom_tool_call': {
      const input = item.arguments ?? item.input
      if (typeof input !== 'string' || typeof item.name !== 'string') return
      tokens = estimateMessage({ role: 'assistant', content: [{ type: 'tool-call', name: item.name, arguments: input }] })
      break
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      tokens = textTokens('tool', item.output)
      break
    case 'compaction':
    case 'context_compaction':
      // Codex 的 estimate_compaction_content_length 先折算回放缓存，再按每 Token 四字节估计。
      if (typeof item.encrypted_content !== 'string') return
      tokens = Math.ceil(item.encrypted_content.length / 12)
      break
    default:
      return
  }
  context.messageTokens = (context.messageTokens ?? 0) + tokens
}
