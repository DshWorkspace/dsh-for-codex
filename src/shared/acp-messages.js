/** v2 的完整消息可以嵌套 content，分片则直接携带单个内容块。 */
export function acpContentParts(entry) {
  if (entry.content) return entry.content
  const part = entry.update?.content
  if (Array.isArray(part)) return part.map(item => item.type === 'content' ? item.content : item)
  return part ? [part] : []
}

// 保留分片之间的空白，便于搜索定位。只在对比原生回复时由调用者去掉首尾空白。
export function acpMessageText(blocks) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('')
}

export function appendAcpText(blocks, type, text) {
  const last = blocks.at(-1)
  if (last?.type === type) last.text += text
  else blocks.push({ type, text })
}

/**
 * 同轮内按角色和原生消息 ID 找回首个分片。完整消息替换预览，位置仍指向首次输出。
 * 无 ID 的推理与回答共用相邻的助手节点，调用计时以第一段回答为准。
 */
export function mergeAcpMessage(items, messages, entry, position, blocks) {
  const { sessionUpdate: kind, messageId } = entry.update
  const role = kind.startsWith('user_') ? 'user' : 'assistant'
  const key = messageId && kind.replace(/_chunk$/, '') + ':' + messageId
  let item = key && messages.get(key)
  if (!item) {
    const previous = items.at(-1)
    item = !key && previous?.kind === role && !previous.plan ? previous
      : { kind: role, time: entry.time, position, blocks: [] }
    if (item !== previous) items.push(item)
    if (key) messages.set(key, item)
  }
  if (!kind.endsWith('_chunk')) item.blocks = []
  if (kind.startsWith('agent_message')) item.answerPosition ??= position
  for (const block of blocks) {
    if (block.type === 'text') appendAcpText(item.blocks, kind.startsWith('agent_thought') ? 'reasoning' : 'text', block.text)
    else item.blocks.push(block)
  }
  return item
}
