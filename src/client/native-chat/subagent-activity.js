export const subagentActivityEvent = 'codex/subagent-activity'
export const subagentActivityKinds = ['started', 'completed', 'interrupted']

const kind = 'codex-subagent-activity'

/** Codex 以任务路径标记通信双方。沿用 DSH 的 relay 来源，不让收件成为用户输入或插话。 */
export function agentRelay({ id, author, kind, text, encrypted }) {
  const label = kind === 'NEW_TASK' ? '任务指派' : kind === 'FINAL_ANSWER' ? '最终答复' : '消息'
  const body = [label, text, encrypted && '正文已加密'].filter(Boolean).join('\n\n')
  return { id, role: 'user', content: [{ type: 'text', text: body }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: author } }
}

/** 活动保持在原生条目的位置，随 DSH 工作过程收起和展开。 */
export const codexSubagentActivity = {
  kind,
  target: 'chat',
  match(event) {
    return event.type === subagentActivityEvent ? { id: event.data.id, role: 'start' } : null
  },
  start(_context, { event }) {
    return event.data
  },
  update({ state }) {
    return state
  },
  buildViewNode({ key, id, start, state }) {
    if (!start) return null
    return {
      key, id, kind, target: 'chat', anchorSeq: start.event.seq, location: start.location,
      visibility: 'visible', groupTree: 'process', data: state,
    }
  },
}
