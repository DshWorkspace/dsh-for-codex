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

// 工具结果只保留展示字段。Read 还可能带有二进制、规则正文和内部引用。
function toolOutput(name, result, receipt) {
  if (name === 'glob' && receipt) {
    const { files = [], totalFiles, clientTruncated, ripgrepTruncated } = receipt
    return { files, total: totalFiles ?? files.length, truncated: Boolean(clientTruncated || ripgrepTruncated) }
  }
  if (name === 'read') {
    if (result.error) return result.error.errorMessage
    if (receipt?.exceededLimit) return '文件内容超过 Grok 读取上限。'
    if (receipt?.isEmpty) return '空文件'
    if (receipt?.contentBlobId && receipt.content == null) return 'Grok 未返回已保存的读取内容。'
    return receipt?.content
  }
  return receipt?.interleavedOutput || receipt?.content || [receipt?.stdout, receipt?.stderr].filter(Boolean).join('\n')
    || Object.values(result).find(value => value?.error)?.error
}

export function toolUpdate(call, done, callId) {
  const field = Object.keys(call).find(key => key.endsWith('ToolCall'))
  const name = field?.slice(0, -8) || 'Grok'
  const { args = {}, result = {} } = call[field] ?? {}
  const { command, description } = args
  const success = result.success
  const path = name === 'glob' ? args.targetDirectory || success?.path : args.path
  const pattern = name === 'glob' ? args.globPattern || success?.pattern : args.pattern
  const query = name === 'webSearch' ? args.searchTerm ?? args.query : args.query
  const url = name === 'webFetch' ? args.url : undefined
  const todos = name === 'updateTodos' && done && args.todos?.map(item => ({
    id: item.id, content: item.content, status: typeof item.status === 'number'
      ? ['pending', 'pending', 'in_progress', 'completed', 'cancelled'][item.status]
      : item.status?.replace('TODO_STATUS_', '').toLowerCase(),
  }))
  const failure = Object.keys(result).some(key => /denied|reject|error|fail|timeout|notfound/i.test(key))
  const content = []
  if (success && name === 'edit') {
    content.push({ type: 'diff', path: success.path || path, oldText: success.beforeFullFileContent,
      newText: success.afterFullFileContent })
  }
  // Grok 把非零退出放在 failure。保留原生失败状态，网页用明确的退出码区分命令退出和调用失败。
  const shell = name === 'shell' ? success ?? result.failure : undefined
  const output = toolOutput(name, result, shell ?? success)
  // 超限回执也会带请求范围，但提示文字不能作为对应行的文件内容。
  const range = name === 'read' && success?.content && !success.exceededLimit && !success.isEmpty && success.readRange
  const kind = { shell: 'execute', edit: 'edit', read: 'read', delete: 'delete', glob: 'search', grep: 'search',
    webSearch: 'fetch', webFetch: 'fetch', xSearch: 'fetch' }[name] ?? 'other'
  // DSH 会把所有网页工具归为「已搜索网页」或「已访问网页」。原生明确拒绝时只展示调用和原因。
  const rejected = kind === 'fetch' && result.rejected
  return { sessionUpdate: done ? 'tool_call_update' : 'tool_call', toolCallId: call.toolCallId || callId,
    title: command || description || [name, path || pattern || query || url].filter(Boolean).join(' '),
    kind: rejected ? 'other' : kind, name,
    ...(Number.isSafeInteger(shell?.exitCode) && { exitCode: shell.exitCode }),
    ...(Number.isFinite(shell?.executionTime) && { durationMs: shell.executionTime }),
    ...(range && { readRange: { startLine: range.startLine, endLine: range.endLine, totalLines: success.totalLines } }),
    rawInput: { command, path, query, url, pattern, description,
      ...(name === 'read' && { offset: args.offset, limit: args.limit }),
      ...(shell?.workingDirectory && { workdir: shell.workingDirectory }) },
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

// 步数上限也会中断本轮。保留 ACP 取消语义，让队列仍按中断处理。
export function turnOutcome(status, maxSteps) {
  if (/INTERRUPT|CANCEL|ABORT/u.test(status)) {
    return { stopReason: 'cancelled', ...(maxSteps && { interruptReason: 'max_steps' }) }
  }
  return { stopReason: /FAIL|ERROR/u.test(status) ? 'error' : 'end_turn' }
}
