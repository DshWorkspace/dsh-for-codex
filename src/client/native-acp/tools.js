import {
  commandCard, externalTool, fileChangeCard, messageCard, projectQuestionReply, readCard, webCard,
} from '../native-chat/tool-cards.js'
import { scopeTurnFile } from '../native-chat/file-links.js'
import { acpChanges } from './content.js'
import { antigravityTool } from './antigravity-tools.js'

function present(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function toolOutput(call, terminal) {
  const output = call._meta?.terminal_output?.data ?? terminal?.output
  if (typeof output === 'string') return output
  const text = call.content?.flatMap(item =>
    item.type === 'content' && item.content?.type === 'text' ? [item.content.text] : [])
  return text?.length ? text.join('\n') : call.rawOutput
}

function claudeMcp(call, name) {
  const air = call._meta?.jetbrains?.air?.mcp
  if (present(air?.tool) && present(air.server)) return air
  if (!present(name) || !name.startsWith('mcp__')) return
  const separator = name.indexOf('__', 5)
  if (separator > 5 && name.length > separator + 2) return { server: name.slice(5, separator), tool: name.slice(separator + 2) }
}

// Grok 的负偏移从文件末尾起算。只有回执给出了可核对的绝对行号，才在代码卡片上标行。
function grokRead(path, input, { readRange, rawOutput }) {
  const { startLine, endLine, totalLines } = readRange
  if (startLine >= 1 && endLine <= totalLines && typeof rawOutput === 'string') {
    const rows = rawOutput.split(/\r?\n/)
    if (rows.length === endLine - startLine + 1) {
      const lines = rows.map((text, i) => ({ number: startLine + i, text }))
      return readCard(path, startLine, input.limit, rawOutput, { totalLines, lines })
    }
  }
  return readCard(path, input.offset, input.limit)
}

/** 只在原始工具更新时解读补丁、文件正文与来源特有的回执。终端另外送达，发布时再关联。 */
export function parseAcpTool(call, cwd, replay, capabilities) {
  const { rawInput: input, status } = call
  // Grok 首帧先给出扩展中的工具身份，标准 kind 可能随下一帧才到达。
  const grok = capabilities?.grok && call._meta?.['x.ai/tool']
  const kind = call.kind ?? (grok?.namespace === 'grok_build' ? grok.kind : undefined)
  if (capabilities?.antigravity) {
    const card = antigravityTool(call, cwd, replay, call.rawOutput?.output ?? toolOutput(call))
    if (card) return card
  }
  const claude = capabilities?.claude && call._meta?.claudeCode?.toolName
  const mcp = capabilities?.claude && claudeMcp(call, claude)
  if (mcp) return { external: mcp }
  if (status === 'completed') {
    if (Array.isArray(call.todos)) return { name: 'todo_write', args: { todos: call.todos } }
    const changes = acpChanges(call.content, cwd)
    if (changes.length) {
      const write = claude === 'Write' || (capabilities?.opencode && call.name === 'write')
      return fileChangeCard(changes, write ? 'write' : 'edit')
    }
  }
  if (kind === 'execute' && present(input?.command)) {
    const bash = capabilities?.grok && call.rawOutput?.type === 'Bash'
    return { command: input.command, shell: claude === 'PowerShell' ? 'pwsh' : 'bash',
      cwd: bash ? call.rawOutput.current_dir : input.workdir,
      description: input.description ?? input.command_description }
  }
  if (kind === 'read') {
    const path = input?.file_path ?? input?.path ?? (capabilities?.grok ? input?.target_file : undefined)
    if (present(path)) {
      const file = scopeTurnFile(path, cwd)
      if (capabilities?.agentHost && call.readRange) return grokRead(file, input, call)
      return readCard(file, input.offset, input.limit)
    }
  }
  if (kind === 'fetch' && (present(input?.url) || present(input?.query))) return webCard(input)
  if (kind === 'search' && present(input?.pattern)) {
    const search = capabilities?.agentHost || capabilities?.opencode ? call.name : present(claude) && claude.toLowerCase()
    if (capabilities?.agentHost && search === 'glob' && status === 'completed' && call.rawOutput?.files) {
      const { files, total, truncated } = call.rawOutput
      return { name: search, args: input, meta: { shape: 'paths', paths: files, total, truncated }, output: files.join('\n') }
    }
    if (search === 'grep' || search === 'glob') return { name: search, args: input }
  }
  if (call.name === 'send_message' && present(input?.target) && present(input.message)) {
    return messageCard(input.target, input.message)
  }
  if (claude === 'SendMessage' && present(input?.to) && present(input.message)) {
    return messageCard(input.to, input.message)
  }
  if ((claude === 'Agent' || claude === 'Task') && present(input?.prompt)) return { name: 'subagent', args: input }
}

function shellCard(call, parsed, output, terminal, background, failed) {
  const { rawOutput, _meta, status } = call
  const exitCode = call.exitCode ?? _meta?.terminal_exit?.exit_code ?? terminal?.exitCode
    ?? rawOutput?.exitCode ?? rawOutput?.exit_code
  const text = typeof output?.output === 'string' ? output.output : output
  // Agent Host 用 failure 表示非零退出。拒绝、取消和仅有显示终端的失败不能据此推断进程已执行。
  const exited = status === 'failed' && Number.isSafeInteger(call.exitCode) && call.exitCode !== 0
  const isError = failed && !exited
  const running = !failed && status !== 'completed'
  return commandCard(parsed.command, text ?? '', isError ? undefined : exitCode, {
    ...parsed, durationMs: call.durationMs, background, running, isError,
  })
}

/** 任务启动、问答和终端完成各有自己的到达顺序，始终沿用原调用身份。 */
export function projectAcpTool(item, launched, task, question) {
  const { call, card, terminal } = item
  const isError = task ? ['failed', 'cancelled'].includes(task.status) : ['failed', 'cancelled'].includes(call.status)
  if (question) return projectQuestionReply(question)
  const output = task ? task.output ?? task.id : card?.output ?? toolOutput(call, terminal)
  if (card?.command) return shellCard(call, card, output, terminal, launched || Boolean(task), isError)
  // 启动回执也可能早于完整的工具参数。即使退回通用行也要保留后台身份。
  const input = card?.args ?? call.rawInput ?? (call.locations ? { locations: call.locations } : {})
  const args = task ? { ...input, run_in_background: true } : input
  if (card?.name) return { ...card, args, output, isError }
  const name = card?.external?.tool ?? (present(call.title) ? call.title : call.name ?? call.toolCallId)
  return externalTool({ name, args, output, isError }, card?.external?.server, call.rawOutput?.error)
}
