import { openCodeHistoryState } from './history.mjs'
import { compactEntry, openCodeInput, openCodeResult, openCodeStep, openCodeText } from './projection.mjs'
import { openCodeShell, openCodeTool } from './tools.mjs'

function messageID(event) {
  // 与 OpenCode SessionMessage.ID.fromEvent 一致，idle 和自动压缩由事件派生消息 ID。
  return event.id?.replace(/^evt_/, 'msg_')
}

function toolEvent(record, step, { type, data, created }) {
  const { id } = data
  const call = step.tools.get(id)
  if (call === null) return
  if (type === 'session.tool.input.started') {
    if (call) return
    const pending = { id, name: data.name, state: { status: 'streaming' }, time: { created } }
    step.tools.set(id, pending)
    record.nativeEntry(openCodeTool(step.id, pending, created, true))
    return
  }
  // 参数分片是未完成的模型 JSON。只有 called 携带已解析的工具输入。
  if (!['session.tool.called', 'session.tool.success', 'session.tool.failed'].includes(type)) return
  if (!call) return true
  if (type === 'session.tool.called') {
    if (call.state.status === 'running') return
    const running = { ...call, time: { ...call.time, ran: created }, state: { status: 'running', input: data.input } }
    step.tools.set(id, running)
    record.nativeEntry(openCodeTool(step.id, running, created))
    return
  }
  const state = { status: type === 'session.tool.success' ? 'completed' : 'error', input: call.state.input,
    content: data.content, metadata: data.metadata, error: data.error }
  step.tools.set(id, null)
  record.nativeEntry(openCodeTool(step.id, { ...call, state, time: { ...call.time, completed: created } }, created))
}

function textEvent(record, step, { type, data, created }, buffered) {
  if (step.completed != null) return
  const kind = type.startsWith('session.text.') ? 'text' : 'reasoning'
  const key = kind + ':' + data.ordinal
  const previous = step.parts.get(key)
  if (type.endsWith('.started')) {
    if (previous == null) step.parts.set(key, '')
    return
  }
  const chunk = type.endsWith('.delta')
  // 取页时服务会把正在生成的文字覆盖到快照。没有偏移量的在途 delta 不能再拼到这个前缀上。
  // 后续 ended 以同一身份替换完整内容，也能纠正附着前错过的推理片段。
  if (chunk && buffered && step.snapshot?.has(key)) return
  const text = chunk ? data.delta : data.text
  if (chunk && !text || !chunk && previous === text) return
  step.parts.set(key, chunk ? (previous ?? '') + text : text)
  record.nativeEntry(openCodeText(step, kind, data.ordinal, text, created, chunk))
}

/** 订阅和快照重叠时按原生身份合并。只有无法在本地定位的变更才返回 true 请求补读。 */
export function createOpenCodeEvents(record, log, inbox = [], fileLink) {
  const state = openCodeHistoryState(log)
  const { known, steps, idle } = state
  let { start, compact } = state
  for (const step of steps.values()) {
    if (step.parts) step.snapshot = new Set([...step.parts].filter(([, text]) => text).map(([key]) => key))
  }
  const pending = new Map(inbox.map(row => [row.id, row]))

  function finish(time, outcome, error, headTurnId) {
    const result = openCodeResult(steps, start, time, outcome, error)
    steps.clear()
    start = compact = undefined
    // 队列连续消费时只结算前一轮。执行结束后才有与原生历史一致的 idle 消息 ID。
    if (!headTurnId || !record.running) record.nativeEntry({ kind: 'done', time, headTurnId, ...result })
    else record.update({ sessionUpdate: 'state_update', state: 'idle', headTurnId, ...result })
  }

  return (event, buffered = false) => {
    const { type, data, created } = event
    if (data.sessionID !== record.info.sessionId) return
    const { inboxID, assistantMessageID } = data
    switch (type) {
      case 'session.renamed':
        record.updateInfo({ title: data.title })
        return
      case 'session.inbox.enqueued':
        if (!known.has(inboxID)) pending.set(inboxID, data.item)
        return
      case 'session.inbox.delivery.changed':
        if (pending.has(inboxID)) pending.set(inboxID, { ...pending.get(inboxID), delivery: data.delivery })
        return
      case 'session.inbox.cancelled':
        pending.delete(inboxID)
        return
      case 'session.inbox.delivered': {
        const row = pending.get(inboxID)
        pending.delete(inboxID)
        if (known.has(inboxID)) return
        if (!row) return true
        if (row.type !== 'user') return
        known.add(inboxID)
        // 只有 delivered 才写对话。队列转插话不再产生第二条用户输入。
        const queued = start != null && row.delivery === 'queue'
        if (queued) finish(created, 'succeeded')
        const entry = openCodeInput(inboxID, row.payload, created, start != null, record.nativeInputs, row.delivery, fileLink)
        if (queued) entry.queued = true
        start ??= created
        record.nativeEntry(entry)
        return
      }
      case 'session.execution.started':
        if (!record.running && !(buffered && created <= idle)) record.update({ sessionUpdate: 'state_update', state: 'running' })
        return
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        if (data.reason === 'shutdown') return true
        const id = messageID(event)
        if (id && known.has(id) || buffered && created <= idle) {
          // active 有可能先于同批历史返回，历史已包含终态时只需重新核对，不再追加一次 done。
          if (buffered && record.running && start == null && created === idle) return true
          return
        }
        if (id) known.add(id)
        finish(created, type.slice('session.execution.'.length), data.error, id)
        return
      }
      case 'session.shell.started':
        if (!known.has(messageID(event))) record.nativeEntry(openCodeShell({ ...data.shell, id: messageID(event), shellID: data.shell.id,
          time: { created: data.shell.time.started } }))
        return
      case 'session.shell.ended':
        return true
      case 'session.compaction.started': {
        const id = data.inputID ?? messageID(event)
        if (known.has(id)) return
        compact = id
        known.add(id)
        record.nativeEntry({ ...compactEntry(created, true), before: id })
        return
      }
      case 'session.compaction.ended':
      case 'session.compaction.failed':
        if (!compact) return !buffered
        steps.set(compact, { tokens: data.tokens })
        compact = undefined
        record.nativeEntry(compactEntry(created, false, data.error))
        return
    }
    if (!assistantMessageID) return
    const step = steps.get(assistantMessageID)
    if (type === 'session.step.started') {
      if (known.has(assistantMessageID) && (!step || step.completed != null || step.started >= data.started)) return
      known.add(assistantMessageID)
      steps.set(assistantMessageID, openCodeStep(assistantMessageID, data, data.started))
    } else if (!step) {
      if (!known.has(assistantMessageID)) return true
    } else if (type.startsWith('session.text.') || type.startsWith('session.reasoning.')) {
      // 服务与 Host 在同一台机器。首页已经返回后产生的分片肯定不在快照中，
      // 即使还在取老消息或读取会话选项也要续写。
      textEvent(record, step, event, buffered && created <= state.observed)
    } else if (type.startsWith('session.tool.')) {
      return toolEvent(record, step, event)
    } else if (type === 'session.step.first-token') {
      step.firstToken ??= created
    } else if (type === 'session.step.ended' || type === 'session.step.failed') {
      step.completed = created
      step.tokens = data.tokens
      step.parts.clear()
    }
  }
}
