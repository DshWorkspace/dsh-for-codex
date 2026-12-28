import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/src/client/contract/events.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { rememberAcpOptions } from './defaults.js'
import { acpAttachments } from './content.js'
import { submissionAttachments } from '../native-chat/attachments.js'
import { projectNativeQuestions } from '../native-dsh/native-questions.js'
import { createAcpProjections } from './projections.js'
import { combineSnapshots } from '../native-dsh/combine-snapshots.js'
import { acpContextTimeline } from '../native-chat/context-timeline.js'
import { createAcpEventProjector } from './events.js'
import { createAcpTurnIndex } from '../../shared/acp-history.js'
import { waitForRead } from '../../shared/wait-for-read.js'
import { acpRequest, watchAcpSession } from './transport.js'

const accepted = { ok: true, value: { accepted: true } }
const absentProjection = { getSnapshot: () => undefined, subscribe: () => () => {} }
const observed = { reason: 'observed', attachments: [] }
const failed = { reason: 'failed' }
const receiptWaitMs = 1_000

async function waitForReceipt(receipt, signal) {
  if (receipt.observed || signal.aborted) return
  let timeout
  let onAbort
  try {
    const expired = new Promise(resolve => {
      timeout = setTimeout(resolve, receiptWaitMs)
      onAbort = resolve
      signal.addEventListener('abort', onAbort, { once: true })
    })
    await Promise.race([receipt.confirmation.promise, expired])
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', onAbort)
  }
}

export function acpFailure(error, code = 'acp/unavailable') {
  return { code: error?.code ?? code, message: error?.message ?? String(error) }
}

const unsupported = () => ({ ok: false, error: acpFailure('此 ACP Agent 未提供该会话操作。', 'acp/unsupported') })
const ignore = async () => {}

/** 只读的 agy 执行记录沿用 DSH 的一次性子会话地址，不能通过 ACP 恢复写入。 */
export function acpSubagentAddress(info) {
  if (info?.parentId) return { parentSessionId: info.parentId, childSessionId: info.sessionId, mode: 'one-shot' }
}

/** 将单个原生 ACP 会话暴露为 DSH 绑定。绑定释放仅关闭浏览器观察。 */
export function createAcpSession(ctx, ownerSignal, agentId, info, publish, open, onSubmit, web = false) {
  const { sessionId, cwd, blank } = info
  const identity = { agentId, sessionId, cwd }
  const eventSource = new MutableSessionEventSource()
  const acpPermissions = createSnapshotStore([])
  const questionRequests = new Map()
  const userQuestions = createSnapshotStore(projectNativeQuestions([]))
  const acpConfigOptions = createSnapshotStore([])
  const keys = ['todos', 'inbox', 'contextPressure', 'codexStats', 'codexTurnEnvironments', 'tokenUsage', 'acpCalls']
  const projections = new Map(keys.map(name => [name, createSnapshotStore(undefined)]))
  projections.set('goal', createSnapshotStore(null))
  // 仅在 dsh-context 订阅时估算正文，不因每次流式分片预先生成整条时间线。
  const context = createSnapshotStore({ entries: [] })
  projections.set('contextTimeline', combineSnapshots([context],
    ([{ entries, calls }]) => acpContextTimeline(entries, calls)))
  projections.set('userQuestions', userQuestions)
  let attachments = new Map()
  let plans = new Map()
  const address = acpSubagentAddress(info)
  const state = createSnapshotStore({
    sessionId, cwd, blank, running: false, subagent: address ? { address } : null, removed: false, pendingSubmissions: [],
    ...(address && { canAcceptDirectInput: false }),
    openState: 'loading', openError: null, hasMore: false, historyWasPartial: false, loadingOlder: false,
    historyLoadStatus: 'idle', promptError: null, lastAgentError: null, promptAttempted: false, awaitingFirstTurn: false,
  })
  const ready = Promise.withResolvers()
  const submissions = new Map()
  const receipts = new Map()
  let watch
  let stream
  let revision
  let sending
  let hostRunning = false

  function publishInput(edit) {
    state.update(next => {
      edit?.(next)
      // DSH 单独显示发送进度。只有 Host 已受理的轮次才能停止，追加消息仍可停止原轮次。
      next.running = hostRunning && next.agyProgress?.kind !== 'scheduled'
      next.pendingSubmissions = [...submissions.values()].filter(item => item.accepted || item.echo.editKey).map(item => item.echo)
    })
  }

  function acknowledge(submission) {
    if (!submission || submission.accepted) return
    submission.accepted = true
    submission.onAccept?.()
  }

  function retire(requestId, outcome) {
    const submission = submissions.get(requestId)
    if (!submission) return
    submissions.delete(requestId)
    submission.onRetire?.(outcome)
  }

  function observeSubmission(requestId) {
    acknowledge(submissions.get(requestId))
    retire(requestId, observed)
  }

  let project, projectEvents, indexTurns
  async function receive(snapshot, signal, from) {
    const { status, log, permissions, configOptions, error, acceptedRequestIds } = snapshot
    if (snapshot.info?.sessionId !== sessionId || !Array.isArray(log)) return
    // 插话原生回显可能先于 Host 回执。重建该批记录时再按提交 ID 合并两者。
    if (from && log.slice(from).some(entry => entry.kind === 'steer')) from = 0
    const images = await acpAttachments(log, snapshot.queue ?? [], signal, attachments, from)
    if (signal.aborted) return
    if (!from) {
      project = createAcpProjections()
      projectEvents = createAcpEventProjector(agentId, cwd, snapshot.capabilities)
      indexTurns = createAcpTurnIndex()
    }
    const turns = indexTurns(log, from, snapshot.capabilities)
    // 临时轮尾在唤醒后可撤回。原始状态继续用于计量和新消息排队。
    const entries = projectEvents(log, from, snapshot.agyProgress?.kind === 'scheduled' ? 'idle' : status, images, turns)
    const projected = project(snapshot, images, from, turns, entries)
    attachments = images
    plans = new Map()
    questionRequests.clear()
    const active = []
    const settled = []
    let openQuestion = false
    for (const { event: { data } } of entries) {
      if (data.acpPlan) plans.set(data.message.id, data.acpPlan)
      if (data.acpWaitingQuestion) openQuestion = true
      if (!data.acpQuestion) continue
      const { toolCallId, questions, answers } = data.acpQuestion
      if (answers) settled.push({ callId: data.callId, answers })
      else {
        openQuestion = true
        // 终端观察和 ACP 回放都可能有未完成的工具，只有实时反向请求才提供应答身份。
        const request = permissions?.find(item => item.questionToolCallId === toolCallId)
        if (!request) continue
        questionRequests.set(data.callId, request.requestId)
        active.push({ itemId: data.callId, questions })
      }
    }
    hostRunning = status === 'running'
    const received = new Set(acceptedRequestIds)
    for (let i = from; i < log.length; i++) {
      const entry = log[i]
      if (entry.kind === 'prompt') received.add(entry.requestId)
    }
    for (const receipt of receipts.values()) {
      if (!received.has(receipt.requestId)) continue
      receipt.observed = true
      receipt.confirmation.resolve()
      if (sending === receipt) sending = undefined
    }
    for (const requestId of received) observeSubmission(requestId)
    if (status === 'unavailable') {
      sending = undefined
      for (const [id, item] of submissions) { if (item.accepted) retire(id, failed) }
    }
    for (const key of keys) projections.get(key).set(projected[key])
    projections.get('goal').set(projected.goalState)
    acpPermissions.set(permissions?.filter(request => !request.questionToolCallId) ?? [])
    userQuestions.set(projectNativeQuestions(active, settled))
    acpConfigOptions.set(configOptions ?? [])
    rememberAcpOptions(agentId, configOptions ?? [])
    stream = signal
    revision = snapshot.revision
    publishInput(next => {
      // Grok 的原生接收回执可以早于首条消息回显。
      next.blank &&= snapshot.info.blank !== false && !entries.length
      next.cwd = snapshot.info.cwd ?? cwd
      next.acpManagement = snapshot.acpManagement
      next.agyProgress = snapshot.agyProgress
      next.agyToolLabels = snapshot.agyToolLabels
      if (!web) next.forkedFromId = snapshot.forkedFromId
      next.acpCapabilities = snapshot.capabilities
      next.commands = snapshot.commands ?? []
      next.goal = projected.goal
      next.goalRevision = projected.goalRevision
      next.tier = snapshot.tier
      next.usage = projected.usage
      next.queuePaused = snapshot.queuePaused && snapshot.queue?.length > 0
      next.archived = snapshot.info.archived === true
      next.historyWasPartial = snapshot.historyWasPartial === true
      next.openState = status === 'opening' ? 'loading'
        : status === 'unavailable' && !log.length ? 'error' : 'open'
      next.openError = next.openState === 'error' ? acpFailure(error ?? 'ACP 会话不可用。') : null
      next.lastAgentError = error ? acpFailure(error).message : null
    })
    const snapshotState = state.getSnapshot()
    publish(snapshot.info, { status, running: snapshotState.running, blank: snapshotState.blank, log, turns,
      ...(web && { openQuestion }),
      ...(snapshot.capabilities?.antigravity && { childLabels: snapshot.agyToolLabels?.jobs }) })
    eventSource.replace(entries, false)
    if (!from || context.getSnapshot().calls !== projected.acpCalls || status !== 'running'
      || log.slice(from).some(entry => !['agent_message_chunk', 'agent_thought_chunk'].includes(entry.update?.sessionUpdate))) {
      context.set({ entries, calls: projected.acpCalls })
    }
    if (status !== 'opening') ready.resolve(binding)
  }

  function disconnected(error) {
    acpPermissions.set([])
    questionRequests.clear()
    userQuestions.set(projectNativeQuestions([], userQuestions.getSnapshot().settled))
    acpConfigOptions.set([])
    if (state.getSnapshot().openState === 'loading') {
      publishInput(next => { next.openState = 'error'; next.openError = acpFailure(error) })
      ready.resolve(binding)
    }
  }

  function connect() {
    if (watch || ownerSignal.aborted) return
    if (info.webDraft) {
      state.update(next => { next.openState = 'open' })
      ready.resolve(binding)
      return
    }
    watch = new AbortController()
    watchAcpSession(open, web ? { ...identity, web: '1' } : identity, AbortSignal.any([watch.signal, ownerSignal]), receive, disconnected)
  }

  function disconnect() {
    watch?.abort()
    watch = undefined
  }

  const action = (name, fields, signal) => acpRequest('action', {}, signal ? AbortSignal.any([signal, ownerSignal]) : ownerSignal,
    { ...identity, action: name, ...fields })

  // HTTP 只确认加载到哪个版本。等同一条观察流应用该版本，避免旧回执覆盖更新的配置。
  async function loadConfigOptions() {
    const signal = stream
    const result = await action('options', {}, signal)
    signal.throwIfAborted()
    if (revision >= result.revision) return
    const applied = Promise.withResolvers()
    const stop = state.subscribe(() => {
      if (revision >= result.revision) applied.resolve()
    })
    try { await waitForRead(applied.promise, signal) } finally { stop() }
  }

  async function control(name, fields) {
    try {
      await action(name, fields)
      return accepted
    } catch (error) {
      const failure = acpFailure(error)
      if (name === 'cancel') publishInput(next => { next.promptError = { op: 'stop', error: failure } })
      return { ok: false, error: failure }
    }
  }

  function completePrompt(key, receipt, retry) {
    if (receipts.get(key) === receipt) {
      // 已受理的轮次结束之前的草稿重试资格。保留仍在对账的后续提交。
      for (const [pendingKey, pending] of receipts) {
        receipts.delete(pendingKey)
        if (pending === receipt) break
      }
    }
    if (sending === receipt) {
      sending = undefined
      // 重试的 HTTP 受理也可能只是 Host 核对到旧回执。运行状态继续由观察流确认。
      if (!retry && !state.getSnapshot().queuePaused) hostRunning = true
    }
    if (receipt.observed) observeSubmission(receipt.requestId)
    else acknowledge(submissions.get(receipt.requestId))
    publishInput(next => { next.blank = false; next.promptError = null })
    publish(undefined, { running: state.getSnapshot().running, blank: false })
    return accepted
  }

  const session = {
    sessionId, getSnapshot: state.getSnapshot, subscribe: state.subscribe,
    workingDirectory: () => state.getSnapshot().cwd,
    executionWorkingDirectory: () => state.getSnapshot().cwd,
    projections: { faceOf: key => projections.get(key) ?? absentProjection },
    planMarkdown: (_, id) => plans.get(id),
    readPlanMarkdown: async (_, id) => plans.get(id),
    manage: (input, signal) => action('manage', { input }, signal),
    readStatus: signal => action('status', {}, signal),
    changeGoal(operation, objective) {
      if (state.getSnapshot().acpCapabilities?.grok) {
        const command = '/goal ' + (operation === 'set' ? objective : operation)
        return session.prompt([{ type: 'text', text: command }], 'queue')
      }
      return control('goal', { operation, objective })
    },
    nativeId: sessionId,
    commandDialog: createSnapshotStore(null),
    acpPermissions,
    acpConfigOptions,
    loadConfigOptions,
    replyPermission: (requestId, optionId) => control('permission', { requestId, optionId }),
    replyForm: (requestId, answer) => action('permission', { requestId, answer }),
    async answerAcpQuestion(callId, answer) {
      const requestId = questionRequests.get(callId)
      if (!requestId) return { ok: true, value: false }
      await session.replyForm(requestId, answer)
      return { ok: true, value: true }
    },
    setConfigOption: (configId, value) => control('config', { configId, value }),
    cancel: () => control('cancel'),
    beginSubmission({ mode, text, attachments: previews, onAccept, onRetire, edit }) {
      const requestId = randomUUID()
      const echo = { requestId, time: Date.now(), text, attachments: previews,
        placement: mode === 'steer' ? 'steering' : hostRunning || state.getSnapshot().queuePaused ? 'queued' : 'transcript' }
      if (edit) {
        echo.editKey = edit.key
        echo.attachments = submissionAttachments(edit.data.content, attachments)
      }
      submissions.set(requestId, { echo, onAccept, onRetire })
      if (edit) publishInput()
      return { requestId, abandon() {
        retire(requestId, failed)
        if (edit) publishInput()
      } }
    },
    async prompt(content, mode, signal, requestId = randomUUID()) {
      if (address || web) return unsupported()
      const blocks = content.map(part => part.type === 'image'
        ? { type: 'image', data: part.data, mimeType: part.mimeType ?? part.mediaType } : part)
      const key = JSON.stringify(blocks)
      const retry = receipts.get(key)
      const receipt = retry ?? { requestId, confirmation: Promise.withResolvers(), observed: false }
      let attempted = false
      try {
        signal?.throwIfAborted()
        ownerSignal.throwIfAborted()
        if (sending !== undefined) throw new Error('请等待当前消息确认。')
        // 图片编码、文件上传完成后才能核对完整输入。将本次草稿的接纳和释放回调交给原提交。
        if (receipt.requestId !== requestId && submissions.has(requestId)) {
          const submission = submissions.get(requestId)
          submissions.delete(requestId)
          requestId = receipt.requestId
          submission.echo.requestId = requestId
          submissions.set(requestId, submission)
        }
        if (receipt.observed) return completePrompt(key, receipt, retry)
        receipts.set(key, receipt)
        sending = receipt
        publishInput(next => { next.promptError = null; next.promptAttempted = true })
        attempted = true
        onSubmit(receipt.requestId)
        const submitting = action('prompt', { content: blocks, requestId: receipt.requestId, ...(mode === 'steer' && { mode }) }, signal)
        const result = await Promise.race([submitting, receipt.confirmation.promise])
        if (!receipt.observed && result?.accepted !== true) throw new TypeError('Agent 暂未确认接收消息。')
        return completePrompt(key, receipt, retry)
      } catch (reason) {
        if (receipt.observed && attempted) return completePrompt(key, receipt, retry)
        const uncertain = attempted && (reason instanceof TypeError || signal?.aborted)
        if (uncertain) {
          // 等不到回执时只释放编辑器，保留原请求身份供迟到的 SSE 和同正文人工重试对账。
          if (!signal?.aborted) await waitForReceipt(receipt, ownerSignal)
          if (receipt.observed) return completePrompt(key, receipt, retry)
        } else if (attempted && !retry && receipts.get(key) === receipt) receipts.delete(key)
        if (sending === receipt && attempted) sending = undefined
        retire(requestId, failed)
        const error = uncertain
          ? acpFailure('无法确认 ACP 消息是否送达，请核对会话后再发送。', 'acp/result-unknown') : acpFailure(reason)
        publishInput(next => { next.promptError = { op: 'send', error } })
        return { ok: false, error }
      }
    },
    rename: async () => unsupported(),
    async readAttachment({ attachmentId }) {
      const value = attachments.get(attachmentId)
      return value ? { ok: true, value: { attachment: value.attachment, data: value.data } } : unsupported()
    },
    resumeQueue() {
      return session.updateQueue(null, { kind: 'resume' })
    },
    async updateQueue(itemId, change) {
      if (state.getSnapshot().acpCapabilities?.opencode) {
        if (!['remove', 'steer', 'resume'].includes(change.kind)) return unsupported()
        if (change.kind === 'resume') {
          if (!state.getSnapshot().queuePaused) return unsupported()
          itemId = projections.get('inbox').getSnapshot()['next-turn'][0].id
        }
      }
      return control('queue', { itemId, change })
    },
    command: async () => ({ ok: true, value: { matched: false } }),
    loadOlder: ignore,
    loadThrough: ignore,
    consumeOlder: () => false,
  }
  const binding = { sessionId, ctx, session, eventSource }
  return { binding, ready: ready.promise, connect, disconnect }
}
