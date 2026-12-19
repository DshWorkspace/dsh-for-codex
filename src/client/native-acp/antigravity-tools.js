import { scopeTurnFile } from '../native-chat/file-links.js'
import { commandOutput } from '../native-chat/tools.js'
import { acpChanges } from './content.js'

function present(value) {
  return typeof value === 'string' && value.trim() !== ''
}

// 回执只在开头携带计时及退出码。命令本身也能输出完全相同的文本。
function shell(input, raw, text, done) {
  if (!present(input.CommandLine)) return
  const command = input.CommandLine
  const args = { command, description: present(input.toolSummary) ? input.toolSummary : command }
  if (!done) return { name: 'bash', args }
  const warning = /^The tool's output was truncated due to being too long\.[^\n]*\n\nHere is a preview with the middle of the output truncated:\n/.exec(text)?.[0] ?? ''
  const header = /^Command exited with code (-?\d+)\.(?:\n\nCommand output:\n|\n\nNo output from the command\.|$)/.exec(text.slice(warning.length))
  const exit = raw?.exit_code ?? (header && Number(header[1]))
  // 没有退出码时沿用 DSH 的持久终端结果，仍能展开原始内容，也不会被当成退出码 0。
  if (!Number.isSafeInteger(exit)) return { name: 'bash', args: { command } }
  const output = header ? warning + text.slice(warning.length + header[0].length) : text
  // DSH 会解释输出最后一行的状态标记。正文碰巧以它结尾时，补上真实的零退出码。
  const marker = /\n\[(?:exit code: (?:-?\d+|null)|killed by signal: [^\]\n]+)\]$/.test(output)
  return { name: 'bash', args, output: commandOutput(output, exit, marker) }
}

/** 只有连续且完整的行号区间才能交给原生代码卡片，部分字节和额外提示原样展示。 */
function readFile(input, path, text) {
  const args = { file_path: path }
  if (/^Showing binary file of type image\/[\w.+-]+$/.test(text)) {
    return { name: 'read_image', args, meta: { path, acpImage: true } }
  }
  const card = { name: 'read', args }
  const start = Number(input.StartLine)
  const end = Number(input.EndLine)
  if (Number.isSafeInteger(start) && start > 0) args.offset = start
  if (Number.isSafeInteger(end) && end >= (args.offset ?? 1)) args.limit = end - (args.offset ?? 1) + 1
  const header = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(text)
  if (!header) return card
  const [offset, last, totalLines] = header.slice(1).map(Number)
  if (!Number.isSafeInteger(totalLines) || offset < 1 || last < offset || last > totalLines) return card
  const range = offset === 1 && last === totalLines ? undefined : offset === last ? String(offset) : offset + '–' + last
  const body = text.slice(header[0].length).replace(/\n$/, '')
  // 简版保留了真实起止行，但中间缺失的正文不能按连续行交给代码卡片。
  if (/^<truncated \d+ bytes>$/m.test(body)) {
    args.offset = offset
    if (range) card.meta = { agyReadRange: range }
    return card
  }
  const rows = body.split('\n')
  if (rows.length !== last - offset + 1) return card
  const lines = []
  for (const row of rows) {
    const number = offset + lines.length
    const prefix = number + ': '
    if (!row.startsWith(prefix)) return card
    lines.push({ number, text: row.slice(prefix.length) })
  }
  args.offset = offset
  card.meta = { path, offset, totalLines, lines, ...(range && { agyReadRange: range }) }
  card.output = '<path>' + path + '</path>\n<type>file</type>\n<content>\n' + body + '\n</content>'
  return card
}

// 终端日志没有 ACP 的前后全文。只接受文件和替换次数都与参数匹配的成功回执。
function appliedEdits(path, input, text) {
  const edits = input.Edits ?? [input]
  if (!Array.isArray(edits) || !edits.length || !edits.every(edit => present(edit?.Target) && typeof edit.Replacement === 'string')) return
  const single = /^Made 1 replacement in (.+) starting at line \d+ \([^)]+\)\.$/.exec(text)
  const batch = /^Applied (\d+) edits? \((\d+) replacements?\) in (.+) \([^)]+\)\.$/.exec(text)
  if (single) {
    if (edits.length !== 1 || single[1] !== input.Path) return
  } else if (!batch || Number(batch[1]) !== edits.length || Number(batch[2]) !== edits.length || batch[3] !== input.Path) return
  return edits.map(edit => ({ path, oldText: edit.Target, newText: edit.Replacement }))
}

function mutation(name, input, path, call, cwd, text) {
  const changes = call.status === 'completed' ? acpChanges(call.content, cwd) : []
  if (!changes.length && text) {
    let diffs
    if (name === 'edit') diffs = appliedEdits(path, input, text)
    else if (text === 'Created file.' && !input.Overwrite && !input.Append && typeof input.Content === 'string') {
      diffs = [{ path, oldText: null, newText: input.Content }]
    }
    if (diffs) changes.push({ path, diffs })
  }
  // 保留原参数大小写。DSH 会把 write.content 当成整文件新增，覆盖写缺旧内容时不能给出该字段。
  const { Path, ...fields } = call.rawInput ?? call.args
  return { name, args: { file_path: path, ...fields }, changes }
}

/** 仅用于握手已识别的 agy。在线 title 是给人看的命令或摘要，终端重放才用它保存工具名。 */
export function antigravityTool(call, cwd, replay, output) {
  let input = call.rawInput ?? call.args
  // 简版参数的截断由日志解码器确认。仅从派生卡片排除该字段，原始参数仍可检查。
  if (call.agyTruncated) {
    input = { ...input }
    for (const key of call.agyTruncated) delete input[key]
  }
  const done = call.status === 'completed'
  const text = typeof output === 'string' ? output.replace(/\r\n/g, '\n') : ''
  const receipt = text.replace(/^(?:Created At: [^\n]+\nCompleted At: [^\n]+\n)?(?:Duration: [\dhms. ]+\n)?/, '')
  const card = input && toolCard(call, input, cwd, replay, done ? receipt : '', done)
  // DSH 用错误回执的第一行做折叠摘要。保留后续详情，不能拿失败正文推断成功的差异或退出码。
  if (call.status === 'failed' || call.status === 'cancelled') {
    const error = receipt.replace(/^Encountered error in step execution: /, '')
    if (error && error !== text) return { ...card, output: error }
  }
  return card
}

function toolCard(call, input, cwd, replay, text, done) {
  const name = call.name ?? (replay ? call.title : undefined)
  switch (name) {
    case 'call_mcp_tool':
      // 内层名称只用于显示。MCP 的 bash、edit 等不能派发到对应的本地工具插槽。
      if (present(input.ToolName) && present(input.ServerName)) return { name, args: call.rawInput ?? call.args }
      break
    case 'run_command':
      return shell(input, call.rawOutput, text, done)
    case 'read_file':
    case 'write_file':
    case 'edit_file': {
      if (!present(input.Path)) return
      const path = scopeTurnFile(input.Path, cwd)
      return name === 'read_file' ? readFile(input, path, text)
        : mutation(name === 'edit_file' ? 'edit' : 'write', input, path, call, cwd, text)
    }
    case 'generate_image': {
      const saved = /^Generated image is saved at (.+)\.$/.exec(text)?.[1]
      if (present(saved)) return { name: 'imageGeneration', args: input,
        meta: { path: scopeTurnFile(saved, cwd), acpImage: true } }
      break
    }
    case 'search_web':
      if (present(input.query)) return { name: 'web_search', args: input }
      break
    case 'manage_task':
      if (input.Action === 'list') return { name: 'job_list', args: input,
        output: text === 'No background tasks are currently running.' ? '(no background jobs)' : undefined }
      if (!present(input.TaskId)) return
      if (input.Action === 'status') {
        const [task, status] = text.split('\n', 2)
        const running = task === 'Task: ' + input.TaskId && status === 'Status: RUNNING'
        return { name: 'job_output', args: { job_id: input.TaskId }, ...(running && { meta: { agyTaskRunning: true } }) }
      }
      if (input.Action === 'kill') return { name: 'job_kill', args: { job_id: input.TaskId } }
      break
    case 'invoke_subagent':
      if (present(input.Prompt)) return { name: 'subagent', args: {
        description: input.Role || input.TypeName, prompt: input.Prompt, model: input.Model, workspace: input.Workspace,
      } }
      break
    case 'send_message':
      if (present(input.Recipient) && present(input.Message)) return {
        name: 'send_message', args: { target: input.Recipient, message: input.Message },
      }
      break
    case 'manage_subagents':
      if (input.Action === 'list') return { name: 'list_agents', args: input }
      if (input.Action === 'kill_all') return { name: 'interrupt_agent', args: { action: input.Action } }
      if (input.Action === 'kill' && Array.isArray(input.ConversationIds) && input.ConversationIds.length
        && input.ConversationIds.every(present)) {
        const ids = input.ConversationIds
        return { name: 'interrupt_agent', args: ids.length === 1 ? { target: ids[0] } : { targets: ids } }
      }
  }
}
