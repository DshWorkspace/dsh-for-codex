/** 一个已加入的原生会话共用一份文字前缀。只转发有起点的助手消息，避免中途加入时误把半句当成全文。 */
export function createAssistantText(listeners) {
  const active = new Map()

  function publish(message, content) {
    const frame = { ...message.header, ...content }
    for (const listener of listeners) listener(frame)
  }

  function flush(message) {
    clearTimeout(message.timer)
    message.timer = undefined
    const delta = message.pending
    if (!delta) return
    message.pending = ''
    const first = !message.text
    message.text += delta
    publish(message, first ? { text: message.text } : { delta })
  }

  function finish(message, text) {
    active.delete(message.header.itemId)
    clearTimeout(message.timer)
    // 原生完成内容可能经过修订。历史到达前保留正确的预览，断线或取消则撤掉未完成文字。
    if (text === message.text + message.pending) flush(message)
    else if (text !== message.text) publish(message, { text })
  }

  function clear(turnId) {
    for (const message of active.values()) {
      if (turnId === undefined || message.header.turnId === turnId) finish(message, '')
    }
  }

  function receive(method, { turnId, item, itemId, startedAtMs, delta }) {
    if (method === 'item/started' && item.type === 'agentMessage') {
      const previous = active.get(item.id)
      if (previous) finish(previous, '')
      const header = { type: 'assistant-text', turnId, itemId: item.id, startedAtMs }
      const message = { header, text: '', pending: item.text }
      active.set(item.id, message)
      flush(message)
    } else if (method === 'item/agentMessage/delta') {
      const message = active.get(itemId)
      if (!message || message.header.turnId !== turnId) return
      message.pending += delta
      // 首段立即显示，之后合并短时间内的碎片。新查看者只重放已经广播的部分。
      if (!message.text) flush(message)
      else message.timer ??= setTimeout(() => flush(message), 40)
    } else if (method === 'item/completed' && item.type === 'userMessage') {
      // 插话会中断当前生成，Codex 可能不再发送旧消息的完成通知。已完成的消息已移出 active，仍由历史接管。
      clear(turnId)
    } else if (method === 'item/completed' && item.type === 'agentMessage') {
      const message = active.get(item.id)
      if (message?.header.turnId === turnId) finish(message, item.text)
    }
  }

  return {
    receive,
    replay(listener) {
      for (const { header, text } of active.values()) if (text) listener({ ...header, text })
    },
    clear,
  }
}
