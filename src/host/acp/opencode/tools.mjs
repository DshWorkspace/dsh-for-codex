import { openCodeFailure } from './projection.mjs'

const kinds = new Map([
  ['shell', 'execute'], ['bash', 'execute'], ['read', 'read'], ['edit', 'edit'], ['write', 'edit'], ['patch', 'edit'],
  ['glob', 'search'], ['grep', 'search'], ['websearch', 'fetch'], ['webfetch', 'fetch'],
])

// 工具可来自任意插件。只摘取已知可展示的参数，不透传插件上下文、凭据和模型的原生重放字段。
function argumentsFor(kind, input) {
  const values = {}
  const fields = {
    execute: ['command', 'workdir', 'description'], read: ['path'], edit: ['path'],
    search: ['path', 'pattern', 'include'], fetch: ['url', 'query'], other: ['description'],
  }
  for (const key of fields[kind]) if (typeof input?.[key] === 'string') values[key] = input[key]
  if (kind === 'read') {
    if (Number.isSafeInteger(input?.offset)) values.offset = input.offset
    if (Number.isSafeInteger(input?.limit)) values.limit = input.limit
  }
  return values
}

/** 审批预览和成功回执都使用 OpenCode 的 FileDiff 格式。 */
export function openCodeChanges(input, metadata) {
  const files = Array.isArray(metadata?.files) ? metadata.files : []
  const changes = files.flatMap(file => typeof file?.file === 'string' ? [{
    type: 'diff', path: file.file,
    ...(typeof file.patch === 'string' && { patch: { format: 'git_patch', text: file.patch } }),
  }] : [])
  // write 可能只确认写入的路径，没有修改前的正文。不能将覆盖文件展示成新建。
  if (!changes.length && typeof input?.path === 'string' && input.path) changes.push({ type: 'diff', path: input.path })
  return changes
}

// 内置 question 的回执按题号保留原始选择值。文本摘要里的逗号不能可靠地区分选项和自填值。
function questionReply(input, answers) {
  const rows = input?.questions
  if (!Array.isArray(rows) || !rows.length || !Array.isArray(answers) || rows.length !== answers.length) return
  const questions = [], replies = []
  for (const [index, row] of rows.entries()) {
    if (typeof row?.question !== 'string' || !Array.isArray(row.options)
      || !row.options.every(option => typeof option?.label === 'string')
      || !Array.isArray(answers[index]) || !answers[index].every(value => typeof value === 'string')) return
    const id = 'q' + index
    const options = row.options.map(({ label, description }) => ({ label,
      ...(typeof description === 'string' && { description }) }))
    questions.push({ id, question: row.question, options, multi_select: row.multiple === true })
    const labels = new Set(options.map(option => option.label))
    const selected = answers[index].filter(value => labels.has(value))
    const custom = answers[index].filter(value => !labels.has(value))
    if (custom.length > 1) return
    replies.push({ id, selected, ...(custom.length && { custom: custom[0] }) })
  }
  return { questions, answers: replies }
}

/** 工具 ID 只在所属模型消息中唯一。完成回执和后续更新必须落回同一张卡片。 */
export function openCodeTool(messageID, tool, time, first = false) {
  const { name, id, state } = tool
  const { metadata } = state
  const kind = kinds.get(name) ?? 'other'
  const input = argumentsFor(kind, state.input)
  const complete = state.status === 'completed'
  const failed = state.status === 'error'
  const update = { sessionUpdate: first ? 'tool_call' : 'tool_call_update', toolCallId: messageID + ':' + id,
    name, kind, title: input.command || name, rawInput: input,
    status: complete ? 'completed' : failed ? 'failed' : 'in_progress' }
  const entry = { kind: 'update', time, update }
  if (kind === 'execute') {
    if (Number.isSafeInteger(metadata?.exit)) update.exitCode = metadata.exit
    const ran = tool.time.ran ?? tool.time.created
    if (tool.time.completed >= ran) update.durationMs = tool.time.completed - ran
  }
  if (!complete && !failed) return entry
  const output = state.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')
  update.rawOutput = output || (failed ? openCodeFailure(state.error, '工具调用失败') : '')
  if (complete && kind === 'edit') update.content = openCodeChanges(input, metadata)
  if (complete && name === 'question') Object.assign(entry, questionReply(state.input, metadata?.answers))
  if (complete && name === 'todowrite' && Array.isArray(metadata?.todos)) {
    update.todos = metadata.todos.flatMap((row, index) =>
      typeof row?.content === 'string' && typeof row.status === 'string'
        ? [{ id: String(index), content: row.content, status: row.status }] : [])
  }
  return entry
}

/** 用户直接执行的 Shell 不属于模型工具，也不作为可编辑的对话输入。 */
export function openCodeShell(shell) {
  const { status, command, time, output, exit, shellID } = shell
  const state = { input: { command }, status: status === 'running' ? 'running' : status === 'exited' ? 'completed' : 'error',
    content: output && [{ type: 'text', text: output.output }], metadata: { exit } }
  const entry = openCodeTool('shell', { id: shellID, name: 'shell', time, state }, time.created, status === 'running')
  return { ...entry, kind: 'shell', before: shell.id }
}
