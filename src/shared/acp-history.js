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

/** 游标是 Agent 的不透明标识，不能用 DSH 投影的轮号冒充原生回退点。 */
export function acpHistoryTurns(log, capabilities) {
  const turns = []
  const byMessage = new Map()
  const cursors = []
  let current
  for (const [index, entry] of log.entries()) {
    const { update } = entry
    if (update?.childSessionId) continue
    const kind = update?.sessionUpdate
    if (kind === 'cursor_update') {
      if (update.cursorId && update.anchor) cursors.push({ update, current })
      continue
    }
    const id = update?.messageId
    if (entry.kind === 'prompt' || kind === 'user_message_chunk' || kind === 'user_message') {
      const marker = update?._meta?.promptIndex
      if (!current || entry.kind === 'prompt' || current.answered
        || (id && current.userId && current.userId !== id)
        || (marker != null && current.promptIndex != null && marker !== current.promptIndex)) {
        current = { start: index, content: [], index: turns.length }
        turns.push(current)
      }
      if (id) current.userId = id
      if (Number.isSafeInteger(marker) && marker >= 0) current.promptIndex = marker
      if (entry.kind === 'prompt') {
        current.sent = true
        current.content = entry.content
      } else if (!current.sent && update.content) {
        if (kind === 'user_message') current.content = []
        if (Array.isArray(update.content)) current.content.push(...update.content)
        else current.content.push(update.content)
      }
    } else if (current && ['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) {
      current.answered = true
      if ((kind === 'agent_message_chunk' || kind === 'agent_message') && id) current.messageId = id
    }
    if (current && id) byMessage.set(id, current)
    if (entry.kind === 'done') current = undefined
  }

  for (const { update, current } of cursors) {
    const { cursorId, anchor, capabilities: flags } = update
    const before = anchor.position === 'before' && anchor.type === 'user_message'
    // 在线输入不会被 Claude 回显，游标会锚在上条回复之后，隶属于正提交的输入。
    const target = before ? byMessage.get(anchor.messageId) : current
    if (!target) continue
    if (flags?.rewind) target.rewind = { cursorId }
    if (flags?.fork) {
      const previous = before || flags.rewind ? turns[target.index - 1] : target
      if (previous) previous.fork = { cursorId }
    }
  }
  for (const turn of turns) {
    if (capabilities?.grok && turn.promptIndex != null) {
      turn.fork = turn.rewind = { targetPromptIndex: turn.promptIndex }
    } else if (capabilities?.air?.includes('sessionIndex') && turn.messageId) {
      turn.fork ??= { messageId: turn.messageId }
    }
  }
  return turns
}
