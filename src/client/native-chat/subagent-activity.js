export const subagentActivityEvent = 'codex/subagent-activity'
export const subagentActivityKinds = ['started', 'completed', 'interrupted']

const kind = 'codex-subagent-activity'

/** Codex 委派气泡单独显示来源。其他 Agent 通知仍由 DSH 呈现，轮首需要在正文标明来源。 */
export function agentRelay({ id, author, kind, text, encrypted, codexDelegation }, opensTurn = false) {
  const label = opensTurn ? `来自会话 ${author}`
    : kind === 'NEW_TASK' ? '任务指派' : kind === 'FINAL_ANSWER' ? '最终答复' : '消息'
  const body = codexDelegation ? text : [label, text, encrypted && '正文已加密'].filter(Boolean).join('\n\n')
  return { id, role: 'user', content: [{ type: 'text', text: body }],
    source: { kind: 'agent-message', form: opensTurn ? 'notice' : 'relay', senderSessionId: author,
      ...(codexDelegation && { codexDelegation }) } }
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
