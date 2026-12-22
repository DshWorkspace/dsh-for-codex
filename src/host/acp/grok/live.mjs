import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { acpMessageText } from '../../../shared/acp-messages.js'
import { AcpHostError } from '../errors.mjs'
import { grokHistory, loadReadContents } from './history.mjs'
import { userEntry, stepEntry, turnOutcome } from './projection.mjs'
import { pendingInteractions } from './interactions.mjs'

// 仅请求校验、权限和前置条件的明确拒绝允许原 ID 重试。连接错误和未知结果仍等回显核对。
const rejectedActions = new Set(['invalid_argument', 'out_of_range', 'unauthenticated', 'permission_denied',
  'failed_precondition', 'not_found', 'unimplemented'])

function message({ content, requestId }, mode) {
  const selectedImages = [], files = [], extraContext = []
  let text = ''
  for (const block of content) {
    if (block.type === 'text') text += block.text
    else if (block.type === 'image') selectedImages.push({ uuid: randomUUID(), mimeType: block.mimeType, data: block.data })
    else if (block.type === 'resource_link') files.push({ path: fileURLToPath(block.uri) })
    else if (block.type === 'resource') extraContext.push(block.resource.text)
    else throw new AcpHostError('Grok 无法发送该附件。', 400)
  }
  return { text, messageId: requestId, mode, selectedContext: { selectedImages, files, extraContext } }
}

function queueRows({ turns = [], queueRevision }, submitted) {
  return turns.flatMap(({ turnId, action, held }) => {
    const user = action?.userMessageAction?.userMessage
    if (!user) return []
    const original = submitted.get(user.messageId)
    const entry = userEntry(user, undefined, original && acpMessageText(original) === user.text ? original : undefined)
    return [{ itemId: JSON.stringify([turnId, queueRevision]), turnId, held, requestId: user.messageId, content: entry.content }]
  })
}

// 生命周期和正文是两条独立的流，finished 可能晚于下一轮的输入。只按运行 ID
// 关联，缺少 requestIndex 的首项是 protobuf 的零值，同一请求的重试不重复计数。
async function watchTurnMetrics(peer, params, signal, live, record) {
  const pending = new Map()
  for await (const { lifecycle } of peer.watch('WatchSessionTurnLifecycle', params, signal)) {
    if (signal.aborted) return
    const { turnId, ttftBreakdown, gatewayRequest, finished } = lifecycle ?? {}
    if (!turnId || !(ttftBreakdown || gatewayRequest || finished)) continue
    const row = pending.get(turnId) ?? { requests: new Set(), models: new Set() }
    const first = ttftBreakdown?.serverFirstTokenMs
    if (Number.isFinite(first) && first >= 0) row.ttftMs ??= Math.round(first)
    if (gatewayRequest) {
      row.requests.add(gatewayRequest.requestIndex ?? 0)
      if (gatewayRequest.modelId) row.models.add(gatewayRequest.modelId)
    }
    if (!finished) {
      pending.set(turnId, row)
      continue
    }
    pending.delete(turnId)
    if (!row.requests.size && row.ttftMs == null) continue
    const metrics = { ttftMs: row.ttftMs, model: [...row.models].join(', ') || undefined }
    // 中途附着可能只看到尾部请求，不能把部分记录当作整轮次数。
    if (row.requests.size && [...row.requests].every(index => index < row.requests.size)) metrics.calls = row.requests.size
    live.grokMetrics = { ...live.grokMetrics, [turnId]: metrics }
    record.nativeChanged()
  }
}

/** 每条会话只跟随一个 daemon。退出视图只撤销自己的流，不调用外部会话的 CloseSession。 */
export async function attachGrok(record, peer, parent, clientInstanceId, verify, submitted) {
  const { sessionId } = record.info
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const params = { sessionId }
  const stream = peer.watch('AttachSession', { sessionId, clientInstanceId }, signal)
  const live = { signal, children: new Map(), peer, sessionId, clientInstanceId, queue: [], interactions: [], tasks: [],
    get turnId() { return turnId }, close: () => controller.abort(), send, cancel, changeQueue, refreshQueue }
  let turnId, turnUsage, startedAt, settledId, observedInput, turnSteers
  let queueRequest = 0, appliedQueueRequest = 0
  let queuedTurns = []
  const promoting = new Set()
  let historyRevision
  let work = []
  function updateTasks() {
    live.tasks = work.map(item => {
      const child = [item.ownerId, item.id, item.metadata?.childSessionId].find(id => live.children.has(id))
      return { kind: item.kind?.endsWith('_SUBAGENT') ? 'child' : 'task', id: item.id,
        command: item.metadata?.command || item.metadata?.description || live.children.get(child) || item.id,
        canStop: Boolean(item.hasAbort), ...(child && { canRead: true, canSend: true, childSessionId: child }) }
    })
    record.nativeChanged()
  }
  function context(state) {
    const token = state.tokenDetails
    if (token?.maxTokens && (live.context?.used !== (token.usedTokens ?? 0) || live.context?.total !== token.maxTokens)) {
      live.context = { used: token.usedTokens ?? 0, total: token.maxTokens }
      record.update({ sessionUpdate: 'usage_update', used: live.context.used, size: live.context.total })
    }
  }
  async function refreshQueue() {
    const seq = ++queueRequest
    const result = await peer.call('ListQueuedTurns', params, signal)
    // 订阅也会触发刷新。只丢弃晚于新版快照返回的旧响应，不能让未完成的请求挡住暂停后的核对。
    if (seq > appliedQueueRequest && !signal.aborted) {
      appliedQueueRequest = seq
      // 原生消息还包含附件和引用正文。转插话时直接使用它，不把这些额外字段暴露给网页。
      queuedTurns = result.turns ?? []
      live.queue = queueRows(result, submitted)
      if (live.pending && live.queue.some(item => item.turnId === live.pending.turnId)) live.pending = undefined
      record.nativeChanged()
    }
  }
  function checkTurn(expected) {
    if (!expected || turnId !== expected) throw new AcpHostError('当前轮次已结束或变更，插话未送达。', 409)
  }
  // delivery=NOW 会停止当前轮次。插话必须单独绑定运行 ID，不能同时指定 delivery 或替换队列项。
  async function inject(userMessage, expectedRunId) {
    const injectionId = userMessage.messageId || randomUUID()
    const userContext = { userMessage: { ...userMessage, messageId: injectionId } }
    const result = await peer.call('SendAction', { sessionId, clientInstanceId,
      action: { injectContextAction: { injectionId, expectedRunId, userContext } } })
    if (result.deliveredAs === 'AGENT_HOST_SEND_DELIVERY_STEERED' && result.turnId === expectedRunId) return result
    // 审批等待或恰好换轮时，Grok 可能已将同一消息排到下一轮，不能重发。
    if (result.deliveredAs === 'AGENT_HOST_SEND_DELIVERY_QUEUE' && result.turnId && result.turnId !== expectedRunId) return result
    throw new AcpHostError('Grok 未确认插话，请核对原会话和队列。', 409)
  }
  async function steerQueued(target, expected) {
    const queued = () => queuedTurns.find(item => item.turnId === target.turnId)
    const original = queued()
    if (original.held) throw new AcpHostError('此消息已暂停，请先核对 Grok 队列。', 409)
    checkTurn(expected)
    const unchanged = item => item?.held && isDeepStrictEqual(item.action, original.action)
    // 先暂停原项，避免核对期间自动出队。只有确认未投递才恢复，断线或回执不明时不擅自重发。
    const { applied } = await peer.call('HoldQueuedTurn', { ...target, held: true })
    if (!applied) throw new AcpHostError('此消息已离开 Grok 队列。', 409)
    let attempted = false, result
    try {
      await refreshQueue()
      signal.throwIfAborted()
      checkTurn(expected)
      if (!unchanged(queued())) throw new AcpHostError('Grok 队列已变化，请重新核对。', 409)
      attempted = true
      result = await inject(original.action.userMessageAction.userMessage, expected)
    } catch (error) {
      if (attempted && !rejectedActions.has(error.code)) {
        throw new AcpHostError('插话结果未知，原消息仅临时暂停，请核对会话和队列。', 409)
      }
      await peer.call('HoldQueuedTurn', { ...target, held: false })
      throw error
    }
    async function finish() {
      await refreshQueue()
      const current = queued()
      if (!current) return true
      if (!unchanged(current)) return false
      if (result.deliveredAs === 'AGENT_HOST_SEND_DELIVERY_STEERED') {
        return (await peer.call('CancelQueuedTurn', target)).cancelled
      }
      // 未能插入本轮时，撤掉 Grok 新排的副本，保留原项的位置及配置。
      if (result.turnId !== target.turnId) {
        const copy = queuedTurns.find(item => item.turnId === result.turnId)
        if (!isDeepStrictEqual(copy?.action, original.action)) return false
        const removed = await peer.call('CancelQueuedTurn', { sessionId, turnId: result.turnId })
        if (!removed.cancelled) return false
      }
      return (await peer.call('HoldQueuedTurn', { ...target, held: false })).applied
    }
    // 插话已被接收。清理失败与投递失败的恢复方式不同，不能让用户再次提交。
    if (!await finish().catch(() => false)) {
      throw new AcpHostError('Grok 已接收消息，但未确认队列清理结果，请核对队列。', 409)
    }
  }
  async function changeQueue(itemId, change) {
    const expected = turnId
    await verify()
    await refreshQueue()
    signal.throwIfAborted()
    const row = live.queue.find(item => item.itemId === itemId)
    if (!row) throw new AcpHostError('Grok 队列已变化，请重新核对。', 409)
    const target = { sessionId, turnId: row.turnId }
    if (promoting.has(row.turnId)) throw new AcpHostError('此消息正在转为插话。', 409)
    if (change?.kind === 'hold' || change?.kind === 'release') {
      await peer.call('HoldQueuedTurn', { ...target, held: change.kind === 'hold' })
    } else if (change?.kind === 'move') {
      const order = live.queue.map(item => item.turnId)
      if (!Number.isInteger(change.index) || change.index < 0 || change.index >= order.length) {
        throw new AcpHostError('无效的队列位置。', 400)
      }
      order.splice(order.indexOf(row.turnId), 1)
      order.splice(change.index, 0, row.turnId)
      await peer.call('ReorderQueuedTurns', { sessionId, turnIds: order })
    } else if (change?.kind === 'remove') {
      await peer.call('CancelQueuedTurn', target)
      // 只有原生队列确认取消后才释放附件。提交去重仍由会话回执负责。
      submitted.delete(row.requestId)
    } else if (change?.kind === 'edit') {
      const text = change.content?.map(block => block.text).join('')
      if (!text?.trim()) throw new AcpHostError('请输入新的消息正文。', 400)
      await peer.call('EditQueuedTurn', { ...target, userMessage: { text } })
      submitted.delete(row.requestId)
    } else if (change?.kind === 'steer') {
      promoting.add(row.turnId)
      try {
        return await steerQueued(target, expected)
      } finally {
        promoting.delete(row.turnId)
        await refreshQueue().catch(() => {})
      }
    } else throw new AcpHostError('Grok 不支持该队列操作。', 409)
    await refreshQueue()
  }
  async function send(entry, steer) {
    const expected = turnId
    await verify()
    signal.throwIfAborted()
    if (steer) checkTurn(expected)
    const userMessage = message(entry, live.mode)
    const { requestId, content } = entry
    // 以原生回显作为聊天的唯一来源。回显可能先于 SendAction 的接收回执。
    submitted.set(requestId, content)
    let result
    try {
      result = steer ? await inject(userMessage, expected) : await peer.call('SendAction', { sessionId, clientInstanceId, delivery: 1,
        action: { userMessageAction: { userMessage } } })
    } catch (error) {
      if (rejectedActions.has(error.code) && observedInput !== requestId
        && !live.queue.some(item => item.requestId === requestId)) submitted.delete(requestId)
      throw error
    }
    if (!result.turnId && !result.deliveredAs) throw new AcpHostError('Grok 未确认投递，请核对原会话。', 409)
    if (result.turnId && requestId !== observedInput && result.turnId !== settledId
      && result.deliveredAs !== 'AGENT_HOST_SEND_DELIVERY_STEERED') {
      live.pending = { turnId: result.turnId, requestId }
    }
    void refreshQueue().catch(() => {})
  }
  async function cancel() {
    const expected = turnId
    if (!expected) throw new AcpHostError('没有可停止的 Grok 轮次。', 409)
    const result = await peer.call('InterruptTurn', { sessionId, turnId: expected })
    if (!result.interrupted) throw new AcpHostError('此轮已结束，请核对当前会话。', 409)
  }
  async function receive(event) {
    const { conversationState: state, interactionUpdate: update, turnStarted, turnSettled } = event
    const time = Number(event.recordedAtMs) || Date.now()
    if (turnStarted) {
      turnId = turnStarted.turnId
      turnSteers = 0
      startedAt = Number(event.recordedAtMs) || undefined
      turnUsage = undefined
      record.update({ sessionUpdate: 'state_update', state: 'running' })
    } else if (update) {
      // Grok 2 的整轮用量随 turnEnded 先到，只有匹配的 turnSettled 才能结束本轮。
      if (update.turnEnded) {
        const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = update.turnEnded
        if (inputTokens != null && outputTokens != null) {
          turnUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }
        }
        return
      }
      const user = update.userMessageAppended?.userMessage
      const read = update.toolCallCompleted?.toolCall?.readToolCall?.result?.success
      if (read?.contentBlobId) await loadReadContents(peer, sessionId, [read], signal)
      const original = user && submitted.get(user.messageId)
      const entry = user ? userEntry(user, time, original) : stepEntry(update, time)
      if (entry) {
        if (user) {
          if (user.turnSteer) turnSteers++
          observedInput = user.messageId
          // 排队回执还可能被撤销。只在首条正式输入回显时取网页提交的正文，终端输入由终端负责。
          if (!user.turnSteer && live.titleFirstPrompt) {
            const firstPrompt = original && acpMessageText(original).trim()
            if (firstPrompt) void live.titleFirstPrompt(firstPrompt).catch(() => {})
            live.titleFirstPrompt = undefined
          }
          if (live.pending?.requestId === observedInput) live.pending = undefined
          entry.nativeTurn = turnId
          if (startedAt && entry.kind === 'prompt') entry.time = startedAt
          if (live.queue.some(item => item.turnId === turnId)) entry.queued = true
        }
        record.nativeEntry(entry)
      }
    } else if (event.subagentStarted) {
      const { childSessionId, label } = event.subagentStarted
      live.children.set(childSessionId, label)
      updateTasks()
    } else if (state) {
      const revision = event.historyRevision
      const rewrite = revision?.cause?.endsWith('_REWRITE') && historyRevision !== revision.revision
      historyRevision = revision?.revision
      if (rewrite) {
        const log = await grokHistory(peer, sessionId, state, submitted, signal)
        if (!signal.aborted) record.applyHistory(record.transport, log)
      }
      context(state)
    } else if (turnSettled && turnSettled.turnId === turnId) {
      settledId = turnId
      turnId = undefined
      if (live.pending?.turnId === turnSettled.turnId) live.pending = undefined
      const usage = turnSettled.usage ?? turnUsage
      if (usage) record.update({ sessionUpdate: 'turn_completed', usage: { ...usage,
        totalTokens: Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0) } })
      const end = Number(turnSettled.settledAtMs)
      const outcome = turnOutcome(turnSettled.outcome, turnSettled.stopReason === 'AGENT_HOST_TURN_STOP_REASON_MAX_STEPS_REACHED')
      record.update({ sessionUpdate: 'state_update', state: 'idle', ...outcome,
        ...(end >= startedAt && { durationMs: end - startedAt }) })
      // Grok 为每条插话另存一个历史条目。回退锚点属于本轮首条输入，不能取最后一条插话。
      const { checkpoint } = await peer.call('ReadSession', params, signal)
      const saved = checkpoint?.conversationState
      if (saved?.turns?.length > turnSteers && saved.lastRun?.runId === settledId) {
        const [head] = await grokHistory(peer, sessionId, { turns: saved.turns.slice(-1 - turnSteers) }, submitted, signal)
        if (!signal.aborted && head?.before) record.nativeAnchor(head)
      }
    }
  }
  async function consume(events, next) {
    try {
      for await (const event of events) {
        if (signal.aborted) return
        if (!event.keepalive) await next(event)
      }
      throw new Error('Grok stream ended')
    } catch {
      if (signal.aborted) return
      live.close()
      record.disconnect(new AcpHostError('Grok 实时连接中断，正在重新核对会话。', 503))
    }
  }
  try {
    // 快照可以和 turnStarted 共用 eventId。先读快照指向的不可变内容，再按顺序处理已缓冲的事件。
    const first = (await stream.next()).value
    const state = first?.conversationState
    if (!state) throw new AcpHostError('Grok 未返回可用的会话快照。', 409)
    historyRevision = first.historyRevision?.revision
    const log = await grokHistory(peer, sessionId, state, submitted, signal, page => record.nativePreview(page))
    signal.throwIfAborted()
    live.start = () => {
      context(state)
      // 该只读接口没有单独的能力位。缺失或中断时仍保留正文、用量结算和审批。
      void watchTurnMetrics(peer, params, signal, live, record).catch(() => {})
      void consume(stream, receive)
      void consume(peer.watch('WatchSessionInteractions', params, signal), event => {
        live.interactions = pendingInteractions(live, (event.snapshot ?? event.state).interactions ?? [])
        record.nativeChanged()
      })
      void consume(peer.watch('WatchSessionBackgroundWork', params, signal), event => {
        work = (event.snapshot ?? event.state).work ?? []
        updateTasks()
      })
      void refreshQueue().catch(() => {})
    }
    return { live, state, log }
  } catch (error) {
    live.close()
    throw error
  }
}
