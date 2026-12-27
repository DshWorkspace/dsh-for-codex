import { acpContentParts } from './acp-messages.js'

/** 终端完整快照替换此前的字节，包括期间追加的分片。保留日志位置、能力和退出状态。
 * Host 用条目身份跟随迟到插话造成的位置变化，增量游标也依赖该身份。
 * 浏览器按下标替换拼接后的条目，避免修改已经发布的快照。 */
export function compactTerminalOutputs(log, terminals, from = 0, copyPrefix = false) {
  if (!from) terminals.clear()
  for (let i = from; i < log.length; i++) {
    const update = log[i].update
    const kind = update?.sessionUpdate
    if (kind !== 'terminal_update' && kind !== 'terminal_output_chunk') continue
    if (!update.terminalId || typeof (update.output?.data ?? update.data) !== 'string') continue
    const key = JSON.stringify([update.childSessionId, update.terminalId])
    let outputs = terminals.get(key)
    if (!outputs) terminals.set(key, outputs = [])
    if (kind === 'terminal_update') {
      for (const ref of outputs) {
        const entry = copyPrefix ? log[ref] : ref
        const { output, data, ...fields } = entry.update
        if (copyPrefix && ref < from) log[ref] = { ...entry, update: fields }
        else entry.update = fields
      }
      outputs.length = 0
    }
    outputs.push(copyPrefix ? i : log[i])
  }
}

/** Host 与输入栏按同一组能力判断能否在新连接中打开原会话。 */
export function canResumeSession(capabilities) {
  return Boolean(capabilities.loadSession || capabilities.sessionCapabilities?.resume != null)
}

/** 只读历史按需连接原会话。模型和权限入口都必须等用户操作后才能加载。 */
export function canLoadOptions(state) {
  return !state.subagent && state.acpManagement?.attached === false && canResumeSession(state.acpCapabilities)
}

/** 页面和 Host 只根据握手及 Agent 公布的位置启用原生写操作。 */
export function acpHistorySupport(capabilities = {}) {
  const { grok, sessionCapabilities: methods = {}, air = [] } = capabilities
  return {
    rename: Boolean(grok || methods?.title || air.includes('sessionRename')),
    delete: Boolean(grok || methods?.delete),
    archive: Boolean(methods?.archive || air.includes('sessionArchive')),
    fork: Boolean(grok || methods?.fork),
    rewind: Boolean(capabilities.agentHost || methods?.rewind || grok || (!capabilities.v2 && air.includes('sessionRewind'))),
  }
}

/** 根会话只在原生轮次结束时结算。v2 子会话的空闲事件不结束主轮次。 */
export function acpTurnEnded({ kind, update }) {
  return kind === 'done' || (!update?.childSessionId && (update?.sessionUpdate === 'turn_completed'
    || update?.sessionUpdate === 'state_update' && update.state === 'idle'))
}

/** Agent 已开始处理本轮的输出信号，Host 本地排队和用户输入占位均不算答复。 */
export function acpAnswerUpdate(kind) {
  return ['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)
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

  function applyNativeAnchor(turn, entry) {
    if (entry.nativeTurn) turn.fork = { throughTurnId: entry.nativeTurn }
    if (!entry.before) return
    // 原生运行 ID 只在当前 daemon 有效。下一条输入的历史引用才是持久的上一轮末尾。
    const previous = turns[turn.index - 1]
    // 两轮间可能已有独立压缩的边界。仅同一条输入补发游标时才替换已有位置。
    if (previous && (!previous.fork?.baseHistoryBlobId || turn.rewind)) previous.fork = { baseHistoryBlobId: entry.before }
    turn.rewind = { cursorId: entry.before }
  }

  return (log, from, capabilities) => {
    // 上一批的最后一轮可以在结束后才取得落盘位置，此时 current 已经清空。
    const last = turns.at(-1)
    if (from && last?.sent && log[last.start].before && last.rewind?.cursorId !== log[last.start].before) {
      applyNativeAnchor(last, log[last.start])
    }
    const first = current?.index ?? turns.length
    for (let index = from; index < log.length; index++) {
      const entry = log[index]
      const { update } = entry
      if (update?.childSessionId) continue
      const kind = update?.sessionUpdate
      // 分支以回复之后第一条独立消息为界。轮内自动压缩属于该轮，不截断其后的回复。
      if (entry.before && (entry.kind === 'shell' || (!current && kind === 'auto_compact_started'))) {
        const previous = turns.at(-1)
        if (previous?.sent && !previous.fork?.baseHistoryBlobId) previous.fork = { baseHistoryBlobId: entry.before }
      }
      if (entry.kind === 'shell') {
        if (current) current.ended = true
        current = undefined
        turns.push({ start: index, index: turns.length, content: [], ended: true })
      }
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
          applyNativeAnchor(current, entry)
          current.sent = true
          current.content = entry.content ?? []
        } else if (!current.sent && update.content) {
          if (kind === 'user_message') current.content = []
          current.content.push(...acpContentParts(entry))
        }
      } else if (current && acpAnswerUpdate(kind)) {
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
      const headTurnId = entry.headTurnId ?? update?.headTurnId
      if (headTurnId && turns.length) turns.at(-1).headTurnId = headTurnId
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
