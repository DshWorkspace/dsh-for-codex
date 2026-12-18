import { scopeTurnFile } from '../native-chat/file-links.js'
import { commandOutput } from '../native-chat/tools.js'
import { acpChanges } from './content.js'

// 简版日志被截断的参数仍可供检查，但不能拿来定位文件、复制命令或还原差异。
function complete(value) {
  return typeof value === 'string' && !/ <truncated \d+ bytes>$/.test(value)
}

function present(value) {
  return complete(value) && value.trim() !== ''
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
  const body = text.slice(header[0].length).replace(/\n$/, '')
  const rows = body.split('\n')
  if (offset < 1 || last > totalLines || rows.length !== last - offset + 1) return card
  const lines = []
  for (const row of rows) {
    const number = offset + lines.length
    const prefix = number + ': '
    if (!row.startsWith(prefix)) return card
    lines.push({ number, text: row.slice(prefix.length) })
  }
  args.offset = offset
  card.meta = { path, offset, totalLines, lines }
  card.output = '<path>' + path + '</path>\n<type>file</type>\n<content>\n' + body + '\n</content>'
  return card
}

// 终端日志没有 ACP 的前后全文。只接受文件和替换次数都与参数匹配的成功回执。
function appliedEdits(path, input, text) {
  const edits = input.Edits ?? [input]
  if (!Array.isArray(edits) || !edits.length || !edits.every(edit => present(edit?.Target) && complete(edit.Replacement))) return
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
    else if (text === 'Created file.' && !input.Overwrite && !input.Append && complete(input.Content)) {
      diffs = [{ path, oldText: null, newText: input.Content }]
    }
    if (diffs) changes.push({ path, diffs })
  }
  // 保留原参数大小写。DSH 会把 write.content 当成整文件新增，覆盖写缺旧内容时不能给出该字段。
  const { Path, ...fields } = input
  return { name, args: { file_path: path, ...fields }, changes }
}

/** 仅用于握手已识别的 agy。在线 title 是给人看的命令或摘要，终端重放才用它保存工具名。 */
export function antigravityTool(call, cwd, replay, output) {
  const input = call.rawInput ?? call.args
  if (!input) return
  const done = call.status === 'completed'
  const text = done && typeof output === 'string' ? output.replace(/\r\n/g, '\n')
    .replace(/^(?:Created At: [^\n]+\nCompleted At: [^\n]+\n)?(?:Duration: [^\n]+\n)?/, '') : ''
  const name = call.name ?? (replay ? call.title : undefined)
  switch (name) {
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
      if (input.Action === 'status') return { name: 'job_output', args: { job_id: input.TaskId } }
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
