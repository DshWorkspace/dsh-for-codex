import { projectAcpEvents } from '../client/native-acp/events.js'
import { projectCodexTurns } from '../client/native-chat/events.js'

/** 导出使用相同的对话事件转换，正文保留 Codex 原始 Markdown。 */
export function formatCodexMarkdown(thread, turns, formatSessionMarkdown, cancelledToolCalls = []) {
  const title = thread.name?.trim() || thread.preview?.trim() || thread.id
  const events = projectCodexTurns(turns, {
    createdAt: thread.createdAt,
    renderMarkdown: text => text,
    // DSH Markdown 忽略 Agent 来信。保留原始工具记录，超出网页展示上限的委派也能完整导出。
    delegationsAsTools: true,
    cancelledToolCalls: Map.groupBy(cancelledToolCalls, call => call.turnId),
    firstSeq: 1,
  }).map(({ event }) => event)
  events.unshift({ type: 'session/title', data: { title } })
  return formatSessionMarkdown(events)
}

/** 与网页共用 ACP 的完整历史投影。会话引用只传用户和助手正文，排除工具输入与执行结果。 */
export function formatAcpMarkdown(snapshot, agentId, formatSessionMarkdown, reference = false) {
  const { info, status, log } = snapshot
  const events = projectAcpEvents(log, status, agentId, undefined, info.cwd, snapshot.capabilities).map(({ event }) => event)
  const title = info.title?.trim() || info.sessionId
  const selected = reference ? events.filter(event => !event.type.startsWith('tool/')) : events
  selected.unshift({ type: 'session/title', data: { title } })
  return formatSessionMarkdown(selected)
}
