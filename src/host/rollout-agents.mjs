import { encryptedAgentPrompt } from '../shared/codex-subagents.js'

// 只从结构化 agent_message 中移除 Codex 消息头。用户输入、工具结果也可能引用相同的文字。
const envelope = /^Message Type: (NEW_TASK|MESSAGE|FINAL_ANSWER)\r?\nTask name: [^\r\n]+\r?\nSender: [^\r\n]+\r?\nPayload:\r?\n/u

function incoming(item, timestamp) {
  const { author, content, id } = item
  if (!id || !author || !Array.isArray(content)) return
  const text = content.filter(part => part.type === 'input_text' && typeof part.text === 'string')
    .map(part => part.text).join('')
  const header = envelope.exec(text)
  const body = text.slice(header?.[0].length ?? 0)
  const encrypted = content.some(part => part.type === 'encrypted_content')
  if (!body && !encrypted) return
  return { id, author, kind: header?.[1] ?? 'MESSAGE', text: body, encrypted, completedAtMs: Date.parse(timestamp) }
}

function outgoing(item) {
  if (!item.call_id) return
  const tool = item.name === 'send_message' ? 'sendMessage' : item.name === 'followup_task' ? 'followupTask' : undefined
  if (!tool) return
  let message
  try { message = JSON.parse(item.arguments)?.message } catch { return }
  if (typeof message !== 'string' || !message) return
  return encryptedAgentPrompt(message) ? { tool, encrypted: true } : { tool, text: message }
}

/** 收件独立于原生历史条目。发件只补充调用信息，由同 ID 的原生交互确认目标和结果。 */
export function recordAgentMessage(turn, item, timestamp) {
  if (!turn?.id) return
  const received = item.type === 'agent_message'
  const message = received ? incoming(item, timestamp) : outgoing(item)
  if (!message) return
  const key = received ? 'received' : 'sent'
  const id = received ? item.id : item.call_id
  const previous = turn.agentMessages
  turn.agentMessages = { ...previous, [key]: { ...previous?.[key], [id]: message } }
  return true
}
