/** 取消一次等待不会中断仍被其他视图使用的目录或事件流。 */
export async function waitForRead(operation, signal) {
  if (!signal) return operation
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([operation, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** 页面和 Host 只根据握手及 Agent 公布的位置启用原生写操作。 */
export function acpHistorySupport(capabilities = {}) {
  const { grok, sessionCapabilities: methods = {}, air = [] } = capabilities
  return {
    rename: Boolean(grok || methods?.title || air.includes('sessionRename')),
    delete: Boolean(grok || methods?.delete),
    archive: Boolean(methods?.archive || air.includes('sessionArchive')),
    fork: Boolean(grok || methods?.fork),
    rewind: Boolean(grok || (!capabilities.v2 && air.includes('sessionRewind'))),
  }
}

/** 根会话只在原生轮次结束时结算。v2 子会话的空闲事件不结束主轮次。 */
export function acpTurnEnded({ kind, update }) {
  return kind === 'done' || (!update?.childSessionId && (update?.sessionUpdate === 'turn_completed'
    || update?.sessionUpdate === 'state_update' && update.state === 'idle'))
}

/** 展示、原生锚点和投递核对共用输入边界。分片没有身份时沿用当前输入，插话保留在原轮次。 */
export function acpHistoryTurns(log, capabilities) {
  return createAcpTurnIndex()(log, 0, capabilities)
}

/** 每份日志独立维护原生位置。游标可先于其锚点，增量只处理新条目和仍在变化的轮次。 */
export function createAcpTurnIndex() {
  const turns = []
  const byMessage = new Map()
  const pending = new Map()
  let current

  function applyCursor(update, active) {
    const { cursorId, anchor, capabilities: flags } = update
    const before = anchor.position === 'before' && anchor.type === 'user_message'
    // 在线输入不会被 Claude 回显，游标会锚在上条回复之后，隶属于正提交的输入。
    const target = before ? byMessage.get(anchor.messageId) : active
    if (!target) {
      if (before && anchor.messageId) {
        if (!pending.has(anchor.messageId)) pending.set(anchor.messageId, [])
        pending.get(anchor.messageId).push(update)
      }
      return
    }
    if (flags?.rewind) target.rewind = { cursorId }
    if (flags?.fork) {
      const previous = before || flags.rewind ? turns[target.index - 1] : target
      if (previous) previous.fork = { cursorId }
    }
  }

  return (log, from, capabilities) => {
    const first = current?.index ?? turns.length
    for (let index = from; index < log.length; index++) {
      const entry = log[index]
      const { update } = entry
      if (update?.childSessionId) continue
      const kind = update?.sessionUpdate
      if (kind === 'cursor_update') {
        if (update.cursorId && update.anchor) applyCursor(update, current)
        continue
      }
      const id = update?.messageId
      if (entry.kind === 'prompt' || kind === 'user_message_chunk' || kind === 'user_message') {
        const { promptIndex: marker, promptId } = update?._meta ?? {}
        const echo = current?.sent && !entry.replay && (!promptId || promptId === current.requestId)
        if (!current || entry.kind === 'prompt' || (current.answered && !echo)
          || (promptId && current.requestId && promptId !== current.requestId)
          || (id && current.userId && current.userId !== id)
          || (marker != null && current.promptIndex != null && marker !== current.promptIndex)) {
          if (current) current.ended = true
          current = { start: index, content: [], index: turns.length }
          turns.push(current)
        }
        current.requestId ??= entry.requestId ?? promptId
        if (id) current.userId = id
        if (Number.isSafeInteger(marker) && marker >= 0) current.promptIndex = marker
        if (entry.kind === 'prompt') {
          current.sent = true
          current.content = entry.content ?? []
        } else if (!current.sent && update.content) {
          if (kind === 'user_message') current.content = []
          if (Array.isArray(update.content)) current.content.push(...update.content)
          else current.content.push(update.content)
        }
      } else if (current && ['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) {
        current.answered = true
        if ((kind === 'agent_message_chunk' || kind === 'agent_message') && id) current.messageId = id
      }
      if (current && id && byMessage.get(id) !== current) {
        byMessage.set(id, current)
        if (pending.has(id)) {
          for (const update of pending.get(id)) applyCursor(update, current)
          pending.delete(id)
        }
      }
      if (current && acpTurnEnded(entry)) {
        current.ended = true
        if (entry.rejected) current.rejected = true
        current = undefined
      }
    }

    for (let index = first; index < turns.length; index++) {
      const turn = turns[index]
      if (capabilities?.grok && turn.promptIndex != null) {
        turn.fork = turn.rewind = { targetPromptIndex: turn.promptIndex }
      } else if (capabilities?.air?.includes('sessionIndex') && turn.messageId) {
        if (!turn.fork?.cursorId) turn.fork = { messageId: turn.messageId }
      }
    }
    return turns
  }
}
