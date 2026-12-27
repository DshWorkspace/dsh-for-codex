import { isDeepStrictEqual } from 'node:util'
import { isAcpSessionContext } from '../../shared/acp-files.js'
import { acpHistorySupport, acpHistoryTurns } from '../../shared/acp-history.js'
import { AcpHostError, publicAcpError } from './errors.mjs'
import { grokRequest } from './extensions.mjs'
import { openCodeHistoryState } from './opencode/history.mjs'
import { prepareOpenCodeInput } from './opencode/input.mjs'

function changed() {
  throw new AcpHostError('会话历史已变化，请核对后再操作。', 409)
}

function targetTurn(log, capabilities, body) {
  const turns = acpHistoryTurns(log, capabilities)
  const target = Number.isInteger(body.turn) && turns[body.turn]
  const anchor = body.action === 'fork' ? target?.fork : target?.rewind
  if (!anchor || !isDeepStrictEqual(anchor, body.anchor) || turns.length !== body.turnCount) changed()
  if (capabilities.opencode && body.action === 'rewind'
    && (!body.headTurnId || body.headTurnId !== turns.at(-1).headTurnId)) changed()
  return target
}

async function fork(transport, capabilities, record, body, signal) {
  const { sessionId, cwd, additionalDirectories } = record.info
  const target = body.turn === undefined ? undefined : targetTurn(record.snapshot.log, capabilities, body).fork
  if (capabilities.grok) {
    const response = await grokRequest(transport, 'session/fork', {
      sourceSessionId: sessionId, sourceCwd: cwd, newCwd: cwd, ...target,
    }, signal)
    return { sessionId: response.newSessionId, cwd: response.newCwd ?? cwd }
  }
  const last = body.turn === body.turnCount - 1
  if (transport.read && target && (last || capabilities.opencode)) {
    if (record.busy || record.info.running) changed()
    targetTurn(await transport.read(record.info, signal, record.nativeInputs), capabilities, body)
    if (last && !target.baseHistoryBlobId) return { sessionId: (await transport.agent.request('session/fork', { sessionId, cwd })).sessionId, cwd }
  }
  const anchor = target?.messageId ? {
    _meta: { jetbrains: { air: { fork: { version: 1, messageId: target.messageId } } } },
  } : target
  const response = await transport.agent.request('session/fork', {
    sessionId, cwd, mcpServers: transport.mcpServers?.(capabilities) ?? [], ...(additionalDirectories && { additionalDirectories }), ...anchor,
  })
  return { sessionId: response.sessionId, cwd, ...(additionalDirectories && { additionalDirectories }) }
}

async function rewind(transport, capabilities, record, body, signal, prepare) {
  const { sessionId } = record.info
  const original = targetTurn(record.snapshot.log, capabilities, body)
  let content, submitted
  if (body.text !== undefined) {
    if (typeof body.text !== 'string' || !body.requestId || typeof body.requestId !== 'string') {
      throw new AcpHostError('编辑消息缺少正文或提交 ID。', 400)
    }
    // 只从 Host 已确认的原生历史复用附件，不允许网页替换任意路径或资源链接。
    submitted = original.content.filter(block => block.type !== 'text' && !isAcpSessionContext(block))
    if (body.text.trim()) submitted.unshift({ type: 'text', text: body.text })
    if (!submitted.length) throw new AcpHostError('编辑后的消息不能为空。', 400)
    if (record.receipt(body.requestId, submitted)) return
    // 引用必须在回退前完整读取。等待期间若有新消息，旧锚点不能用于任何覆写。
    const revision = record.snapshot.revision
    content = await prepare(submitted)
    signal.throwIfAborted()
    if (record.snapshot.revision !== revision || record.busy || record.info.running) changed()
  }
  await record.open(transport)
  signal.throwIfAborted()
  // 从只读历史切换到可写会话后，重新核对 Agent 在 load 回放中给出的位置。
  const target = targetTurn(record.snapshot.log, capabilities, body)
  if (record.busy || record.info.running || record.snapshot.queue?.length || !isDeepStrictEqual(original.content, target.content)) changed()
  if (capabilities.grok) {
    const { targetPromptIndex } = target.rewind
    const points = await grokRequest(transport, 'rewind/points', { sessionId }, signal)
    signal.throwIfAborted()
    if (!points.rewind_points?.some(point => point.prompt_index === targetPromptIndex)) changed()
    const result = await grokRequest(transport, 'rewind/execute', {
      sessionId, targetPromptIndex, mode: 'conversation_only', force: false,
    }, transport.signal)
    if (!result.success) throw new AcpHostError('Agent 未能回退对话。', 409)
  } else {
    const params = { sessionId, cursorId: target.rewind.cursorId }
    if (capabilities.opencode) {
      // 编辑重发使用与普通发送相同的命令和附件校验，在回退提交前完成所有本地准备。
      if (content) {
        record.checkNativeInput(body.requestId)
        await prepareOpenCodeInput(content, record.snapshot.commands)
      }
      const log = await transport.read(record.info, signal, record.nativeInputs)
      const latest = targetTurn(log, capabilities, body)
      signal.throwIfAborted()
      if (record.busy || record.info.running || !isDeepStrictEqual(latest.content, original.content)) changed()
      params.cwd = record.info.cwd
      params.nativeHeadId = openCodeHistoryState(log).nativeHeadId
    }
    const result = await transport.agent.request('_session/rewind', params)
    if (!result.rewound) throw new AcpHostError('Agent 拒绝回退，请检查是否还有运行中的任务。', 409)
  }
  const log = record.snapshot.log.slice(0, target.start)
  // 回放的 before 游标可能先于用户消息到达。回退后不能再引用被移除的消息。
  const { cursorId } = target.rewind
  record.applyHistory(transport, cursorId ? log.filter(entry => entry.update?.cursorId !== cursorId) : log)
  if (content) {
    try {
      await record.prompt(body.requestId, content, 'queue', submitted)
    } catch (error) {
      const failure = publicAcpError(error)
      throw new AcpHostError('历史已回退，请核对重新发送的结果。' + failure.message, failure.status, failure.code)
    }
  }
}

/** 写操作只投递到协商后的一个方法。失败时保留目录原值和客户端草稿。 */
export async function mutateHistory(transport, record, body, signal, prepare = blocks => blocks) {
  const capabilities = await transport.ready
  const support = acpHistorySupport(capabilities)
  const { sessionId, cwd } = record.info
  const target = capabilities.opencode ? { sessionId, cwd } : { sessionId }
  const { action } = body
  signal.throwIfAborted()
  if (!support[action === 'unarchive' ? 'archive' : action]) throw new AcpHostError('Agent 未提供该会话操作。', 409)
  if ((record.busy || record.info.running) && ['delete', 'rewind', 'archive'].includes(action)) {
    throw new AcpHostError('会话仍在运行，请先停止或等待它结束。', 409)
  }
  if (action === 'fork') return { session: await fork(transport, capabilities, record, body, signal) }
  if (action === 'rewind') {
    await rewind(transport, capabilities, record, body, signal, prepare)
    return { accepted: true }
  }
  if (action === 'delete') {
    if (capabilities.grok) {
      const result = await grokRequest(transport, 'session/delete', { sessionId, cwd }, transport.signal)
      if (!result.success) throw new AcpHostError('Agent 未能删除会话。')
    } else await transport.agent.request('session/delete', target)
    return { deleted: true }
  }
  if (action === 'rename') {
    const title = typeof body.title === 'string' && body.title.trim()
    if (!title) throw new AcpHostError('请输入会话标题。', 400)
    const response = capabilities.grok
      ? await grokRequest(transport, 'session/rename', { sessionId, cwd, title }, transport.signal)
      : await transport.agent.request(capabilities.sessionCapabilities?.title ? 'session/set_title' : '_session/rename',
        { ...target, title })
    if (response?.success === false) throw new AcpHostError('Agent 未能更新会话标题。')
    record.updateInfo({ title: response?.title ?? title })
  } else {
    const method = capabilities.sessionCapabilities?.archive ? 'session/' : '_session/'
    await transport.agent.request(method + action, target)
    if (action === 'archive' && capabilities.air?.includes('sessionArchive')) record.detach(transport, true)
    record.updateInfo({ archived: action === 'archive' })
  }
  return { session: record.info }
}
