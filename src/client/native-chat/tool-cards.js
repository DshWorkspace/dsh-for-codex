/** 命令回执中的末行标记由 DSH 解释。正文自身以标记结尾时，必须连零退出码一起写明。 */
export function commandCard(command, output, exitCode, {
  cwd, description, durationMs, running, background, isError, shell = 'bash',
}) {
  const known = Number.isSafeInteger(exitCode)
  const args = { command }
  // DSH 会把缺少状态行的普通命令当作成功。未知时沿用可展开原文的持久终端格式。
  if (known || running || background || isError) {
    args.description = typeof description === 'string' && description.trim() ? description : command
  }
  if (typeof cwd === 'string' && cwd) args.workdir = cwd
  if (background) args.run_in_background = true
  const marker = typeof output === 'string' && /\n\[(?:exit code: (?:-?\d+|null)|killed by signal: [^\]\n]+)\]$/.test(output)
  const explicit = known ? exitCode !== 0 || marker : exitCode === null && isError
  if (explicit && !background) output = toolText(output) + '\n[exit code: ' + exitCode + ']'
  const meta = Number.isFinite(durationMs) && durationMs >= 0 ? { codexDurationMs: durationMs } : undefined
  return { name: shell, args, output, isError, meta }
}

/** DSH 工具正文是文本。结构化回执只在展示边界序列化，摘要仍读取原始字段。 */
export function toolText(output) {
  return output == null ? '' : typeof output === 'string' ? output : JSON.stringify(output, null, 2)
}

/** 只传递明确的文件范围，DSH 会用 offset 定位文件。 */
export function readCard(path, offset, limit, body, meta) {
  const args = { file_path: path }
  if (Number.isSafeInteger(offset) && offset > 0) args.offset = offset
  if (Number.isSafeInteger(limit) && limit > 0) args.limit = limit
  const card = { name: 'read', args }
  // DSH 仅在文本封装和逐行元数据同时存在时显示原生代码卡片。
  if (meta) {
    card.meta = { path, offset, ...meta }
    card.output = '<path>' + path + '</path>\n<type>file</type>\n<content>\n' + body + '\n</content>'
  }
  return card
}

export function webCard(args, output) {
  const name = args.url && args.pattern == null ? 'web_fetch' : 'web_search'
  return { name, args, output }
}

export function messageCard(target, message, output) {
  return { name: 'send_message', args: { target, message }, output }
}

/** 工具详情与轮次汇总引用同一批已解析的变更，不能用一处成功补丁覆盖另一处缺失的内容。 */
export function fileChangeCard(changes, name = 'edit', args) {
  const diffs = changes.flatMap(change => change.diffs)
  if (changes.length > 1) args = { paths: changes.map(change => change.path) }
  else if (!args) {
    const [first] = diffs
    // 多处修改没有单一替换参数。完整差异仍由 meta 提供。
    args = name === 'edit' && diffs.length === 1
      ? { file_path: first.path, old_string: first.oldText ?? '', new_string: first.newText }
      : { file_path: changes[0].path }
  }
  return { name, args, meta: { codexFileChanges: changes, ...(diffs.length && { diffs }) } }
}

/** 已保存的异步问答沿用 DSH 原生历史工具卡。 */
export function projectQuestionReply({ questions, answers }, clientUserMessageId) {
  return {
    name: 'ask_user_question',
    args: { questions },
    output: JSON.stringify({ answers }),
    meta: { codexQuestionReply: true, ...(clientUserMessageId && { clientUserMessageId }) },
    isError: false,
  }
}

// MCP 服务返回的失败可能只有 result.content，协议错误则单独提供 error.message。
// 折叠摘要从结构化字段提取，不能改写轨迹、展开详情和导出共用的原始结果。
export function toolErrorMessage(name, error, output) {
  const nonempty = value => typeof value === 'string' && value.trim() !== ''
  const parts = Array.isArray(output) ? output : output?.content
  const text = Array.isArray(parts) && parts.find(part =>
    (part?.type === 'text' || part?.type === 'inputText') && nonempty(part.text))?.text
  const reason = [error?.message, error, text, output?.message, output].find(nonempty)?.trim()
  if (!reason) return
  const prefix = `An error occurred invoking '${name}':`
  return reason.startsWith(prefix) ? reason.slice(prefix.length).trimStart() : reason
}

function toolErrorSummary(name, error, output) {
  const line = firstLine(toolErrorMessage(name, error, output))
  return line && line !== '{' && line !== '[' ? name + ' · ' + line : name
}

export function firstLine(text) {
  return typeof text === 'string' ? text.trim().split(/\r?\n/, 1)[0] : ''
}

// 只提升明确描述对象的参数，不能把任意字符串（例如令牌）当作折叠摘要。
export function toolSummary(tool, input, server) {
  for (const key of ['uri', 'query', 'exactName', 'text', 'url', 'path', 'file_path', 'pattern', 'name']) {
    const target = firstLine(input?.[key])
    if (target) return tool + ' · ' + target
  }
  if (Array.isArray(input?.extensions)) {
    const extensions = input.extensions.map(firstLine).filter(Boolean)
    if (extensions.length) return tool + ' · ' + extensions.join(', ')
  }
  const title = firstLine(input?.title)
  if (title) return tool + ' · ' + title
  return server ? tool + ' · ' + server : tool
}

// 这些操作只有在解析出对应的参数和语义之后才能交给原生卡片。第三方同名调用仍走通用行。
const localTools = new Set([
  'bash', 'pwsh', 'terminal_send', 'read', 'read_image', 'write', 'edit', 'apply_patch', 'imageGeneration',
  'web_search', 'web_fetch', 'grep', 'glob', 'ask_user_question', 'todo_write', 'subagent', 'send_message',
  'wait_agent', 'list_agents', 'interrupt_agent', 'job_list', 'job_output', 'job_kill', 'run_code', 'cua_run_code',
])

/** 外部工具保留自身参数与回执，摘要不写回参数，也不依赖 JSON 格式化后的首行。 */
export function externalTool(card, server, error) {
  const { name, args, output, isError } = card
  const display = server ? server + '.' + name : localTools.has(name) ? 'tool.' + name : name
  if (card.meta) return { ...card, name: display }
  let meta
  if (isError) {
    // 纯文本原生行已显示首行。结构化回执和带身份的外部工具需显式提取原因。
    if (error || server || typeof output !== 'string') meta = { codexToolError: toolErrorSummary(name, error, output) }
  } else {
    const summary = toolSummary(name, args, server)
    if (summary !== name) meta = { toolSummary: summary }
  }
  return { ...card, name: display, meta }
}
