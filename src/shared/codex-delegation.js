export const codexTaskToolsServerName = 'dsh_codex_tasks'
export const taskServers = [codexTaskToolsServerName, 'codex_tui', 'codex_app']

const delegationStart = '<codex_delegation>\n  <source_thread_id>'
const delegationSeparator = '</source_thread_id>\n  <input>'
const delegationEnd = '</input>\n</codex_delegation>'
const delegationTools = new Set(['create_thread', 'send_message_to_thread'])

/** App Server 使用这段原生标记识别来自其他会话的委派。 */
export function delegatedPrompt(threadId, prompt) {
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `${delegationStart}${escape(threadId)}${delegationSeparator}${escape(prompt)}${delegationEnd}`
}

/** 只解码一层。网页需要完整正文，read_thread 在生成摘要时另行截断。 */
export function parseDelegation(source) {
  if (!source?.startsWith(delegationStart) || !source.endsWith(delegationEnd)) return
  const endOfId = source.indexOf(delegationSeparator, delegationStart.length)
  if (endOfId < 0) return
  const unescape = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  return {
    sourceThreadId: unescape(source.slice(delegationStart.length, endOfId)),
    input: unescape(source.slice(endOfId + delegationSeparator.length, -delegationEnd.length)),
  }
}

function isText(item) {
  return item?.type === 'input_text' && typeof item.text === 'string'
}

function textToolOutput(output) {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) {
    return output.filter(isText).map(item => item.text).join('\n')
      || '[non-text output]'
  }
  return '[non-text output]'
}

/** 只有接收端的原生工具输出能够证明委派来源，同名 MCP 调用不参与识别。 */
export function readTaskOutput(item) {
  const text = textToolOutput(item.output)
  const delegation = taskServers.includes(item.namespace) && delegationTools.has(item.name) ? parseDelegation(text) : undefined
  return { text, delegation }
}

/** 混合内容不能只显示其中的文字，否则会丢失原工具行里的其他输出。 */
export function incomingDelegation(item) {
  if (item.type !== 'functionCallOutput' || (Array.isArray(item.output) && !item.output.every(isText))) return
  const { delegation } = readTaskOutput(item)
  if (delegation?.sourceThreadId.trim() && delegation.input.trim()) return delegation
}

/** 创建时目标 ID 只在回执中出现。续聊也以实际投递结果为准，不能用请求参数推断成功。 */
export function outgoingDelegation(item) {
  if (item.type !== 'mcpToolCall' || !taskServers.includes(item.server) || !delegationTools.has(item.tool)) return
  if (typeof item.arguments?.prompt !== 'string' || !item.arguments.prompt.trim()) return
  const created = item.tool === 'create_thread'
  const { result } = item
  if (item.status === 'failed' || result?.isError || item.success === false) {
    const target = item.arguments.threadId
    return { created, failed: true, threadId: !created && typeof target === 'string' ? target : undefined }
  }
  if (item.status !== 'completed' || item.error) return
  let receipt = result?.structuredContent ?? result
  if (!result?.structuredContent && Array.isArray(result?.content)) {
    const [part] = result.content
    if (result.content.length !== 1 || part?.type !== 'text') return
    try { receipt = JSON.parse(part.text) } catch { return }
  }
  if (typeof receipt?.threadId !== 'string' || !receipt.threadId.trim()) return
  if (receipt.state != null && receipt.state !== 'sent') return
  return { created, threadId: receipt.threadId }
}
