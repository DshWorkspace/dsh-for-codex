import { toDiffHunks } from '../file-change.js'
import { scopeTurnFile } from './file-links.js'
import { encryptedAgentPrompt } from '../../shared/codex-subagents.js'

/** 补录工具和模型调用标题共用该标识，避免与迟到的原生条目重复。 */
export function cancelledToolId(id) {
  return `codex:cancelled:${id}`
}

/** DSH 默认正常退出。通常只追加非零或未知退出码，以免上下文查看器误判为失败。 */
export function commandOutput(output, exitCode, explicit = false) {
  if (exitCode === 0 && !explicit) return output
  return `${output}\n[exit code: ${exitCode ?? 'null'}]`
}

function command(item) {
  const { command, cwd, aggregatedOutput, exitCode } = item
  // 事件回放可能借用上一个条目的时间。耗时只取原始计时，不用回填值。
  const elapsed = Number.isFinite(item.startedAtMs) && Number.isFinite(item.completedAtMs)
    ? item.completedAtMs - item.startedAtMs : item.durationMs
  return {
    name: 'bash',
    args: { command, description: command, workdir: cwd },
    output: commandOutput(aggregatedOutput ?? '', exitCode),
    meta: { cwd, codexStatus: item.status, ...(Number.isFinite(elapsed) && elapsed >= 0 && { codexDurationMs: elapsed }) },
    isError: item.status === 'declined' || (item.status === 'failed' && exitCode == null),
  }
}

function fileChange(item, cwd) {
  const output = item.changes.map(({ path, diff }) => `${path}\n${diff}`).join('\n\n')
  const changes = item.changes.map(change => ({ ...change, path: scopeTurnFile(change.path, cwd) }))
  const hunks = changes.map(toDiffHunks)
  const [first] = hunks[0] ?? []
  const isError = item.status === 'failed' || item.status === 'declined'
  const meta = {
    codexStatus: item.status,
    // 回合总览和工具行共享同一批解析结果，同时保留无法解析的原生补丁。
    codexFileChanges: changes.map(({ path, diff }, index) => ({
      path, diffs: hunks[index] ?? [], raw: hunks[index] ? undefined : diff,
    })),
  }
  const parsed = first && hunks.every(Boolean)
  const grouped = item.status === 'completed' && changes.length > 1
  // 多文件结果由同一个编辑工具行展示，单个文件的解析失败只影响其差异视图。
  if (parsed || grouped) {
    return {
      name: 'edit',
      args: grouped ? { paths: changes.map(change => change.path) }
        : { file_path: first.path, old_string: first.oldText ?? '', new_string: first.newText },
      output,
      meta: parsed ? { ...meta, diffs: hunks.flat() } : meta,
      isError,
    }
  }
  return { name: item.type, args: { paths: changes.map(change => change.path) }, output, meta, isError }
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

function collaboration(item) {
  const { tool, model, reasoningEffort, receiverThreadIds = [], agentsStates, status } = item
  const prompt = item.encrypted || encryptedAgentPrompt(item.prompt) ? '正文已加密' : item.prompt
  const output = { status, agentsStates }
  if (tool === 'wait') {
    // Codex 正常结束等待却没有返回任何子智能体状态时，表示已到达等待时限。
    output.timedOut = status === 'completed' && agentsStates != null && Object.keys(agentsStates).length === 0
    return { name: 'wait_agent', args: { targets: receiverThreadIds }, output }
  }
  if ((tool === 'sendMessage' || tool === 'followupTask') && receiverThreadIds.length === 1) {
    const target = item.agentPath ?? receiverThreadIds[0]
    const message = tool === 'followupTask' ? ['后续任务', prompt].filter(Boolean).join('\n\n') : prompt
    // DSH 的发送回执表示目标已接收，不代表目标已读或任务已完成。
    if (status === 'completed') output.status = 'accepted'
    return { name: 'send_message', args: { target, message }, output }
  }
  const args = { prompt: prompt ?? undefined, model: model ?? undefined, reasoningEffort: reasoningEffort ?? undefined }
  // 创建时目标线程尚不存在，其他协作操作则由调用方指定目标。
  if (tool === 'spawnAgent') output.receiverThreadIds = receiverThreadIds
  else if (receiverThreadIds.length) args.receiverThreadIds = receiverThreadIds
  return { name: tool, args, output }
}

function webSearch({ query, action, results }) {
  // 顶层 query 可能只是合并后的摘要，优先保留原生多条查询或页面操作。
  const { queries, url, pattern } = action ?? {}
  if (pattern != null) return { name: 'web_search', args: { url, pattern }, output: results }
  if (url) return { name: 'web_fetch', args: { url }, output: results }
  const args = queries?.length ? { queries } : { query: action?.query ?? query }
  return { name: 'web_search', args, output: results }
}

function imageGeneration(item, cwd, imageId, turnId) {
  const { revisedPrompt, inputImages, transparentBackground, failure, fileId, savedPath, generationId, imageMetadata } = item
  // result 是图片本身。工具事件只携带定位信息，展开时再从当前会话取原图。
  const preview = item.status === 'completed' && !failure && (item.result || imageId || savedPath)
  return {
    name: item.type,
    args: { revisedPrompt: revisedPrompt ?? undefined, inputImages, transparentBackground },
    output: failure ?? { fileId, savedPath, generationId: generationId ?? undefined, imageMetadata },
    meta: preview ? { codexImageGeneration: turnId, codexImageView: imageId ?? null, path: scopeTurnFile(savedPath, cwd) } : undefined,
  }
}

/** 按原生类型分开读取参数和返回值，避免把整条记录当作工具输出。 */
function toolFields(item, cwd, imageId, turnId) {
  switch (item.type) {
    case 'cancelledToolCall':
      return { name: item.name, args: { input: item.input }, output: item.output, isError: true }
    case 'commandExecution':
      return command(item)
    case 'fileChange':
      return fileChange(item, cwd)
    case 'imageView':
      return { name: 'read_image', args: { file_path: item.path },
        meta: { path: scopeTurnFile(item.path, cwd), codexImageView: imageId ?? null } }
    case 'sleep': {
      // DSH 折叠行读取 description，详情保留请求的毫秒数，不能用可被中断的实际耗时替代。
      const { durationMs } = item
      const description = durationMs == null ? undefined : durationMs >= 1000 ? `${durationMs / 1000} s` : `${durationMs} ms`
      return { name: item.type, args: { durationMs, description } }
    }
    case 'webSearch':
      return webSearch(item)
    case 'imageGeneration':
      return imageGeneration(item, cwd, imageId, turnId)
    case 'collabAgentToolCall':
      return collaboration(item)
    case 'hookPrompt':
      return { name: item.type, args: { fragments: item.fragments } }
    default:
      return {
        name: item.tool ?? item.name ?? item.type,
        args: item.arguments ?? {},
        output: item.result ?? item.contentItems ?? item.output ?? item.error,
      }
  }
}

// MCP 服务返回的失败可能只有 result.content，协议错误则单独提供 error.message。
// 折叠摘要从结构化字段提取，不能改写轨迹、展开详情和导出共用的原始结果。
function toolErrorSummary(name, error, output) {
  const nonempty = value => typeof value === 'string' && value.trim() !== ''
  const parts = Array.isArray(output) ? output : output?.content
  const text = Array.isArray(parts) && parts.find(part =>
    (part?.type === 'text' || part?.type === 'inputText') && nonempty(part.text))?.text
  const reason = [error?.message, error, text, output?.message, output].find(nonempty)?.trim()
  if (!reason) return name
  const prefix = `An error occurred invoking '${name}':`
  const message = reason.startsWith(prefix) ? reason.slice(prefix.length).trimStart() : reason
  const line = message.split(/\r?\n/, 1)[0]
  return line && line !== '{' && line !== '[' ? name + ' · ' + line : name
}

/** 将原生命令、文件变更和工具输出交给 DSH 已注册的工具行。 */
export function projectTool(item, cwd, imageId, turnId) {
  const { name, args, output, meta, isError } = toolFields(item, cwd, imageId, turnId)
  const failed = isError ?? (item.status === 'failed' || item.status === 'declined' || item.success === false)
  const external = item.type === 'mcpToolCall' || item.type === 'dynamicToolCall'
  return {
    name, args, isError: failed,
    meta: failed && external ? { codexToolError: toolErrorSummary(name, item.error, output) } : meta,
    output: output == null ? '' : typeof output === 'string' ? output : JSON.stringify(output, null, 2),
  }
}
