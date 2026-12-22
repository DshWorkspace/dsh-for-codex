import { questionReplies } from './question-replies.js'
import { fileAttachmentOf, splitFileAttachmentInput } from './file-attachments.js'
import { displayThreadReferenceText } from './thread-references.js'

function isMessageText(part) {
  return part.type === 'text' && !fileAttachmentOf(part)
}

function textOfParts(parts) {
  return parts.filter(isMessageText).map(part => displayThreadReferenceText(part.text)).join('')
}

/** 将该条原生用户消息中的文本段装入同一个编辑框。附件和引用由原生消息单独保存。 */
export function userInputText(content) {
  return textOfParts(content.flatMap(splitFileAttachmentInput))
}

/** 旧索引只收用户原话。协商回复索引后，按原生阶段提供可见回答，保留没有 phase 的旧版答复。 */
export function inputTexts(item, replies = false) {
  if (replies && item.type === 'agentMessage' && item.text && item.status !== 'inProgress') {
    return [{ reply: item.phase === 'commentary' ? 'commentary' : 'final', text: item.text }]
  }
  if (item.type !== 'userMessage') return []
  return questionReplies(item.content)?.map(reply => reply.answer) ?? [userInputText(item.content)]
}

/** 只从同一条消息截取首次命中。查询词由调用方统一转小写，片段沿用侧栏长度。 */
export function inputSnippet(text, term) {
  const at = text.toLowerCase().indexOf(term)
  if (at < 0) return
  const start = Math.max(0, at - 50)
  return text.slice(start, start + term.length + 110)
}

/** 只解释首个完整命令词。传给 Host 的后续正文不再参与命令匹配。 */
export function inputCommand(content) {
  const text = userInputText(content).trim()
  const separator = text.search(/\s/u)
  const token = separator < 0 ? text : text.slice(0, separator)
  const body = separator < 0 ? '' : text.slice(separator).trimStart()
  if (token === '/plan') return { plan: body }
  if (token === '/compact') return { compact: body }
  if (token === '/goal' && body) return { objective: body }
  return {}
}

/** 识别桌面端随目标保存的用户消息。 */
export function goalCommandObjective(content) {
  return inputCommand(content).objective
}

/** 替换原生输入中的文本，保留独立记录的附件与引用。 */
export function replaceUserInputText(content, text) {
  const parts = content.flatMap(splitFileAttachmentInput)
  if (text === textOfParts(parts)) return content
  const edited = { type: 'text', text, text_elements: [] }
  const firstText = parts.findIndex(isMessageText)
  const input = parts.flatMap((part, index) => {
    if (!isMessageText(part)) return [part]
    return index === firstText && text.trim() ? [edited] : []
  })
  if (firstText === -1 && text.trim()) input.push(edited)
  return input
}
