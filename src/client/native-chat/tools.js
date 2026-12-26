import { commandCard, externalTool, fileChangeCard, firstLine, messageCard, toolErrorMessage, webCard } from './tool-cards.js'
import { toDiffHunks } from '../file-change.js'
import { scopeTurnFile } from './file-links.js'
import { encryptedAgentPrompt } from '../../shared/codex-subagents.js'
import { outgoingDelegation } from '../../shared/codex-delegation.js'

/** 补录工具和模型调用标题共用该标识，避免与迟到的原生条目重复。 */
export function cancelledToolId(id) {
  return `codex:cancelled:${id}`
}

function command(item) {
  const { command, cwd, aggregatedOutput, exitCode } = item
  // 事件回放可能借用上一个条目的时间。耗时只取原始计时，不用回填值。
  const elapsed = Number.isFinite(item.startedAtMs) && Number.isFinite(item.completedAtMs)
    ? item.completedAtMs - item.startedAtMs : item.durationMs
  const isError = item.status === 'declined' || (item.status === 'failed' && exitCode == null)
  const card = commandCard(command, aggregatedOutput ?? '', exitCode, {
    cwd, durationMs: elapsed, running: item.status === 'inProgress', isError,
  })
  card.meta = { ...card.meta, cwd, codexStatus: item.status }
  return card
}

function fileChange(item, cwd) {
  const output = item.changes.map(({ path, diff }) => `${path}\n${diff}`).join('\n\n')
  const changes = item.changes.map(change => {
    const path = scopeTurnFile(change.path, cwd)
    const diffs = toDiffHunks({ ...change, path })
    return { path, diffs: diffs ?? [], raw: diffs ? undefined : change.diff }
  })
  // 无法解析的单个补丁保留原工具和原文。多文件行允许每个文件独立回退。
  const card = changes.length && (changes[0].diffs.length || (item.status === 'completed' && changes.length > 1))
    ? fileChangeCard(changes)
    : { name: item.type, args: { paths: changes.map(change => change.path) }, meta: { codexFileChanges: changes } }
  return { ...card, output, meta: { ...card.meta, codexStatus: item.status } }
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
    return messageCard(target, message, output)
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
  if (pattern != null) return webCard({ url, pattern }, results)
  if (url) return webCard({ url }, results)
  const args = queries?.length ? { queries } : { query: action?.query ?? query }
  return webCard(args, results)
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

/** 只在这里解释 Codex 条目类型和原生状态。 */
export function projectTool(item, cwd, imageId, turnId, forExport) {
  const card = toolFields(item, cwd, imageId, turnId)
  card.isError ??= item.status === 'failed' || item.status === 'declined' || item.success === false
  // DSH 程序行从调用参数读取标题，缺少 description 时会把脚本首行当作标题。
  if (!forExport && item.type === 'mcpToolCall' && item.tool === 'js'
    && (item.server === 'cua_repl' || item.server === 'node_repl')
    && typeof card.args.code === 'string' && card.args.code.trim()) {
    const title = firstLine(card.args.title) || item.server + '.js'
    const reason = card.isError && firstLine(toolErrorMessage(card.name, item.error, card.output))
    const description = reason ? title + ' · ' + reason : title
    const name = item.server === 'cua_repl' ? 'cua_run_code' : 'run_code'
    return { ...card, name, args: { ...card.args, description } }
  }
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    const delegation = outgoingDelegation(item)
    if (delegation?.failed) {
      card.isError = true
      delegation.reason = toolErrorMessage(card.name, item.error, card.output)
    }
    if (delegation) card.meta = { codexDelegation: delegation }
    const error = item.error ?? (card.isError && typeof card.output === 'string' ? card.output : undefined)
    return externalTool(card, item.server, error)
  }
  return card
}
