// 实时 Connect JSON 使用枚举名，历史 protobuf 和提交参数使用相同的枚举序号。
const modeNames = { AGENT_MODE_AGENT: 'default', AGENT_MODE_ASK: 'ask', AGENT_MODE_PLAN: 'plan' }
export const grokModes = Object.values(modeNames)

export function grokMode(mode) {
  return typeof mode === 'number' ? grokModes[mode - 1] : modeNames[mode]
}

/** 实时事件和落盘步骤共用相同的消息、工具和文件差异映射。仅投影可显示字段。 */
export function userEntry(message, time, submitted) {
  const { text, messageId, selectedContext, turnSteer } = message
  const content = submitted ?? [
    ...(text ? [{ type: 'text', text }] : []),
    ...(selectedContext?.selectedImages ?? []).map(({ data, mimeType }) => data
      ? { type: 'image', data, mimeType } : { type: 'text', text: '[图片]' }),
    ...(selectedContext?.files ?? []).map(file => ({ type: 'text', text: file.path })),
  ]
  const workMode = grokMode(message.mode)
  return { kind: turnSteer ? 'steer' : 'prompt', time: Number(message.startedAtMs) || time, requestId: messageId, content,
    ...(!turnSteer && workMode && { environment: { workMode } }) }
}

export function toolUpdate(call, done, callId) {
  const field = Object.keys(call).find(key => key.endsWith('ToolCall'))
  const name = field?.slice(0, -8) || 'Grok'
  const { args = {}, result = {} } = call[field] ?? {}
  const { command, path, pattern, description } = args
  const query = name === 'webSearch' ? args.searchTerm ?? args.query : args.query
  const url = name === 'webFetch' ? args.url : undefined
  const todos = name === 'updateTodos' && done && args.todos?.map(item => ({
    id: item.id, content: item.content, status: typeof item.status === 'number'
      ? ['pending', 'pending', 'in_progress', 'completed', 'cancelled'][item.status]
      : item.status?.replace('TODO_STATUS_', '').toLowerCase(),
  }))
  const success = result.success
  const failure = Object.keys(result).some(key => /denied|reject|error|fail|timeout|notfound/i.test(key))
  const content = []
  if (success && name === 'edit') {
    content.push({ type: 'diff', path: success.path || path, oldText: success.beforeFullFileContent,
      newText: success.afterFullFileContent })
  }
  // Grok 把非零退出放在 failure。保留原生失败状态，网页用明确的退出码区分命令退出和调用失败。
  const shell = name === 'shell' ? success ?? result.failure : undefined
  const receipt = shell ?? success
  const output = receipt?.interleavedOutput || receipt?.content || [receipt?.stdout, receipt?.stderr].filter(Boolean).join('\n')
    || Object.values(result).find(value => value?.error)?.error
  const kind = { shell: 'execute', edit: 'edit', read: 'read', delete: 'delete', glob: 'search', grep: 'search',
    webSearch: 'fetch', webFetch: 'fetch', xSearch: 'fetch' }[name] ?? 'other'
  // DSH 会把所有网页工具归为「已搜索网页」或「已访问网页」。原生明确拒绝时只展示调用和原因。
  const rejected = kind === 'fetch' && result.rejected
  return { sessionUpdate: done ? 'tool_call_update' : 'tool_call', toolCallId: call.toolCallId || callId,
    title: command || description || [name, path || pattern || query || url].filter(Boolean).join(' '),
    kind: rejected ? 'other' : kind, name,
    ...(Number.isSafeInteger(shell?.exitCode) && { exitCode: shell.exitCode }),
    ...(Number.isFinite(shell?.executionTime) && { durationMs: shell.executionTime }),
    rawInput: { command, path, query, url, pattern, description, ...(shell?.workingDirectory && { workdir: shell.workingDirectory }) },
    content, rawOutput: rejected ? rejected.reason || '操作未获批准，未执行。' : output,
    ...(todos && { todos, merge: args.merge }),
    status: !done ? 'in_progress' : failure ? 'failed' : 'completed' }
}

export function stepEntry(update, time) {
  const { textDelta, thinkingDelta, toolCallStarted, toolCallCompleted, summaryStarted, summaryCompleted } = update
  let value
  if (textDelta || thinkingDelta) {
    value = { sessionUpdate: thinkingDelta ? 'agent_thought_chunk' : 'agent_message_chunk',
      content: { type: 'text', text: (textDelta ?? thinkingDelta).text } }
  } else if (toolCallStarted || toolCallCompleted) {
    const { toolCall, callId } = toolCallCompleted ?? toolCallStarted
    if (toolCall) value = toolUpdate(toolCall, Boolean(toolCallCompleted), callId)
  } else if (summaryStarted || summaryCompleted) {
    value = { sessionUpdate: summaryStarted ? 'auto_compact_started' : 'auto_compact_completed' }
  }
  if (value) return { kind: 'update', update: value, time: Number(update.messageStartedAtMs) || time }
}

export function stopReason(status = '') {
  if (/INTERRUPT|CANCEL|ABORT/u.test(status)) return 'cancelled'
  if (/FAIL|ERROR/u.test(status)) return 'error'
  return 'end_turn'
}
