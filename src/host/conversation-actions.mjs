import { isAbsolute } from 'node:path'
import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'
import { CodexRpcError, withCodexReader } from './app-server.mjs'
import { replaceUserInputText, userInputText } from '../shared/user-input.js'
import { isComposerImageUrl } from '../shared/composer-images.js'
import { fileAttachmentOf, splitFileAttachmentInput } from '../shared/file-attachments.js'
import { createProjectOpener } from './project-actions.mjs'
import { readLatestTurn, readThreadTurns } from './live-history.mjs'
import { updateModelSelection, validateModelDraft } from './models.mjs'
import { threadModelOptions } from './model-preferences.mjs'
import { addressableThread, createThreadSubmissionQueue, findThreadSubmission, isArchived, readConversationQueue, resumeThread,
  unarchiveForSubmission, waitForSubmissionReceipt, waitForThreadActivity } from './thread-runtime.mjs'
import { createThreadTitles } from './thread-titles.mjs'
import { resolveInputSkills } from './skills.mjs'
import { createQueuedSteers } from './queued-steers.mjs'
import { isLocalSessionId } from '../shared/local-session.js'
import { createFirstSubmission, explicitlyRejected } from './first-submission.mjs'
import { threadTaskToolsConfig, requireThreadReadTool } from './codex-task-tools-config.mjs'
import { hasThreadReferences, prepareThreadReferences } from '../shared/thread-references.js'

function badRequest(message) {
  return new CodexRpcError({ code: -32602, message })
}

function conflict(reason, message) {
  return new CodexRpcError({ code: -32600, message, data: { reason } })
}

function required(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw badRequest(message)
  return value
}

export function promptInput(input, threadId, resolveFile) {
  if (!Array.isArray(input)) throw badRequest('请输入消息内容。')
  const parts = input.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (splitFileAttachmentInput(part).some(fileAttachmentOf)) throw badRequest('请使用上传回执提交附件。')
      return { type: 'text', text: part.text, text_elements: part.text_elements ?? [] }
    }
    if (part?.type === 'image' && isComposerImageUrl(part.url)) return { type: 'image', url: part.url }
    if (part?.type === 'file') {
      const file = resolveFile?.(threadId, part.receiptId)
      if (file) return file
      throw badRequest('附件上传回执已失效，请重新添加文件。')
    }
    throw badRequest('消息只接受文本、内嵌图片和已上传的文件。')
  })
  if (!parts.some(part => part.type === 'image' || part.text.trim())) throw badRequest('请输入消息内容。')
  return parts
}

async function requireActiveThread(request, threadId) {
  const thread = await addressableThread(request, threadId)
  if (thread.status?.type !== 'active') throw conflict('turn-unavailable', '原轮次已结束或不再运行。')
  return thread
}

function missingQueueItem() {
  return conflict('queue-item-not-found', '这条消息已离开待发队列。')
}

function steerUnavailable(error) {
  return error instanceof CodexRpcError && (error.message === 'no active turn to steer'
    || error.message.startsWith('expected active turn id ')
    || error.data?.codexErrorInfo?.activeTurnNotSteerable !== undefined
    || error.message === 'cannot steer a review turn' || error.message === 'cannot steer a compact turn')
}

/** 向指定的原生轮次插话，并区分明确拒绝接纳与投递结果未知。 */
export async function steerTurn(request, params) {
  try {
    return await request('turn/steer', params)
  } catch (error) {
    if (steerUnavailable(error)) throw conflict('steer-unavailable', error.message)
    throw error
  }
}

async function deleteQueued(request, params) {
  const result = await request('thread/queue/delete', params)
  if (!result.deleted) throw missingQueueItem()
  return result
}

/** 原生暂停队列时，空闲发送仍可启动本次唯一的消息。旧待发项由用户显式继续。 */
export async function startOnlyQueuedMessage(request, threadId, queuedSubmissionId, reportQueuedForLater) {
  const readHead = () => request('thread/queue/list', { threadId, limit: 2 })
  try {
    // 入队期间，CLI 或网页可能刚好结束上一轮。用接纳消息后的状态决定是否启动。
    const { thread } = await request('thread/read', { threadId })
    const idle = thread.status?.type === 'idle'
    if (!idle && !reportQueuedForLater) return {}
    let queue = await readHead()
    if (idle && queue.data.length === 1 && queue.data[0].id === queuedSubmissionId && queue.nextCursor == null) {
      try {
        const started = await request('thread/queue/start', { threadId, queuedSubmissionId })
        // 刚启动就被中断时可能没有 userMessage。回显仍能凭启动回执定位这一轮。
        return { started, ...(reportQueuedForLater && started.turn?.id && { turn: { id: started.turn.id } }) }
      } catch {
        if (!reportQueuedForLater) return {}
        // 原生也可能刚领取消息。只有重新读到仍在等待的条目才让队列接手气泡。
        queue = await readHead()
      }
    }
    if (reportQueuedForLater) {
      const containsSubmission = items => items.some(item => item.id === queuedSubmissionId)
      if (containsSubmission(queue.data) || (queue.nextCursor != null && containsSubmission(await readConversationQueue(request, threadId)))) {
        return { queuedForLater: true }
      }
    }
  } catch {
    // 入队已确认，等待实时队列和历史继续同步。
  }
  return {}
}

/** 在变更归档状态或恢复前确认所选设置仍可用于该线程。 */
export async function validateSubmissionSettings(request, thread, { modelDraft, permissionDraft }, permissions) {
  validateModelDraft(thread, modelDraft)
  if (permissionDraft !== undefined) {
    if (!permissions) throw badRequest('Codex 权限选择不可用。')
    await permissions.validateSelection(request, thread.cwd, required(permissionDraft, '缺少 Codex 权限预设。'))
  }
}

async function submissionThread(request, threadId, fields, permissions) {
  const { unarchive } = fields
  const current = await addressableThread(request, threadId, unarchive === true)
  await validateSubmissionSettings(request, current, fields, permissions)
  return unarchive === true ? unarchiveForSubmission(request, current) : current
}

/** 原生可能在冷恢复时启动旧队列，因此草稿设置随恢复请求一起应用。 */
export async function submissionRuntime(request, thread, fields, signal, permissions, models, taskConfig, creationPermission) {
  const { modelDraft, permissionDraft } = fields
  // 首发已经用创建时的默认值选定目标，重试不能因 Profile 改动而换模型。
  const selection = modelDraft ?? (fields.newSession || fields.worktree ? undefined : await models?.get(thread))
  const settings = {
    ...threadModelOptions(selection, taskConfig, thread),
    ...(permissionDraft && { permissions: permissionDraft }),
  }
  let permission = creationPermission
  const runtime = await resumeThread(request, thread, (id, result) => {
    const confirmed = permissions?.remember(id, result)
    if (permissionDraft) permission = confirmed
  }, settings)
  if (permissionDraft && permission?.profileId !== permissionDraft) {
    ({ permission } = await permissions.switchPermission(thread.id, permissionDraft, signal))
    if (permission?.source !== 'runtime') throw conflict('permission-not-confirmed', 'Codex 尚未确认草稿权限。')
  }
  if (selection) {
    const result = await updateModelSelection(request, { ...selection, threadId: thread.id }, signal, runtime)
    if (modelDraft) await models?.remember(thread.id, result.selection)
  }
  return { runtime, ...(permission && { permission }) }
}

async function startQueued(request, threadId, fields, signal, permissions, scheduleTitle, steers, socketPath, models) {
  const { queuedSubmissionId } = fields
  if (queuedSubmissionId !== undefined) required(queuedSubmissionId, '缺少待发消息 ID。')
  const thread = await submissionThread(request, threadId, fields, permissions)
  if (steers.find(threadId, queuedSubmissionId)) throw uncertainQueueSteer()
  let permission
  function started(result) {
    if (result.turn?.id) scheduleTitle(thread, target.clientUserMessageId, result.turn.id)
    return permission ? { ...result, permission } : result
  }
  const hasDraft = fields.modelDraft !== undefined || fields.permissionDraft !== undefined
  const preparesRuntime = thread.status?.type === 'notLoaded' || fields.unarchive === true || hasDraft
  const queue = await readConversationQueue(request, threadId)
  const target = queuedSubmissionId === undefined ? queue[0] : queue.find(item => item.id === queuedSubmissionId)
  if (!target) {
    if (queuedSubmissionId === undefined) return { queueEmpty: true }
    throw missingQueueItem()
  }
  if (steers.find(threadId, target.id)) throw uncertainQueueSteer()
  const references = hasThreadReferences(target.input, threadId)
  const taskConfig = references && thread.status?.type === 'notLoaded' ? await threadTaskToolsConfig(socketPath, signal, models?.directory) : undefined
  if (references && !taskConfig) await requireThreadReadTool(request, threadId)
  const ready = await submissionRuntime(request, thread, fields, signal, permissions, models, taskConfig)
  if (!preparesRuntime) return started(await request('thread/queue/start', { threadId, queuedSubmissionId: target.id }))
  permission = ready.permission
  async function claimedTurn() {
    const turn = await readLatestTurn(request, threadId, 'full')
    if (turn?.items?.some(item => item.type === 'userMessage' && item.clientId === target.clientUserMessageId)) {
      if (turn.status === 'inProgress') await waitForThreadActivity(request, threadId, signal)
      return { turn }
    }
  }

  // 冷恢复可能已领取队首。始终保留原目标，避免再启动后面的消息。
  if (ready.runtime.status?.type === 'active') {
    const claimed = await claimedTurn()
    if (claimed) return started(claimed)
  }
  if (references && taskConfig) await requireThreadReadTool(request, threadId)
  try {
    const result = await request('thread/queue/start', { threadId, queuedSubmissionId: target.id })
    await waitForThreadActivity(request, threadId, signal)
    return started(result)
  } catch (error) {
    if (!(error instanceof CodexRpcError) || error.code !== -32600
      || !/active or pending turn|queued .*not found/.test(error.message)) throw error
    const claimed = await waitForSubmissionReceipt(signal, claimedTurn)
    if (claimed) return started(claimed)
    if ((await readConversationQueue(request, threadId)).some(item => item.id === target.id)) throw error
    throw conflict('queue-start-unknown', '待发消息已离开队列，暂无法确认是否开始。请检查会话。')
  }
}

function uncertainQueueSteer() {
  return conflict('queue-steer-unknown', '待发消息的插话结果待确认。')
}

async function restoreQueuedSteer(request, steers, record) {
  const { threadId, item: { input, clientUserMessageId } } = record
  try {
    const restored = await request('thread/queue/add', { threadId, input, clientUserMessageId })
    steers.done(record, { restored: restored.queuedSubmission })
    return restored
  } catch (error) {
    // 原生恢复也可能已写入但未收到回执。仅明确拒绝入队时再次开放恢复。
    const rejected = explicitlyRejected(error)
    steers.setStatus(record, rejected ? 'recoverable' : 'unconfirmed')
    throw rejected ? conflict('queue-steer-not-restored', '插话失败，暂时无法恢复待发消息。') : uncertainQueueSteer()
  }
}

async function queueAction(request, threadId, { operation, queuedSubmissionId, expectedTurnId, text }, steers, scheduleTitle) {
  if (operation === 'list') {
    const { data, steers: records } = await steers.read(request, threadId)
    return { data, ...(records.length && { steers: records }) }
  }
  if (!['edit', 'steer', 'remove', 'restore-steer'].includes(operation)) throw badRequest('无效的队列操作。')
  required(queuedSubmissionId, '缺少待发消息 ID。')
  const target = { threadId, queuedSubmissionId }
  const record = steers.find(threadId, queuedSubmissionId)
  if (operation === 'restore-steer') {
    if (!record) throw missingQueueItem()
    if (record.status !== 'recoverable') throw uncertainQueueSteer()
    await addressableThread(request, threadId)
    await steers.match(request, threadId, await readConversationQueue(request, threadId))
    if (!steers.find(threadId, queuedSubmissionId)) return {}
    steers.setStatus(record, 'steering')
    return restoreQueuedSteer(request, steers, record)
  }
  if (record) throw uncertainQueueSteer()
  if (operation === 'remove') return deleteQueued(request, target)
  if (operation === 'edit' && typeof text !== 'string') throw badRequest('缺少待发消息正文。')
  if (operation === 'steer') required(expectedTurnId, '缺少当前轮次 ID。')
  const item = (await readConversationQueue(request, threadId)).find(entry => entry.id === queuedSubmissionId)
  if (!item) throw missingQueueItem()

  if (operation === 'edit') {
    const edited = replaceUserInputText(item.input, text)
    const resolved = edited === item.input ? edited : await resolveInputSkills(request, edited,
      async () => (await addressableThread(request, threadId)).cwd, userInputText(item.input))
    const input = prepareThreadReferences(resolved, threadId)
    if (!input.length) throw badRequest('请输入消息内容。')
    try {
      return await request('thread/queue/update', { ...target, input })
    } catch (error) {
      if (error instanceof CodexRpcError && error.message.startsWith('queued submission not found:')) throw missingQueueItem()
      throw error
    }
  }

  const thread = await requireActiveThread(request, threadId)
  if (hasThreadReferences(item.input, threadId)) await requireThreadReadTool(request, threadId)
  const current = await readLatestTurn(request, threadId, 'notLoaded')
  if (current?.id !== expectedTurnId || current.status !== 'inProgress') {
    throw conflict('turn-unavailable', '原插话轮次已结束或发生变化。')
  }
  // 先原子取走待发项，以免轮次结束时同一条消息又被 Codex 自动领取。
  const queued = steers.begin(threadId, item, expectedTurnId)
  try {
    await deleteQueued(request, target)
  } catch (error) {
    if (explicitlyRejected(error) && error.data?.reason !== 'queue-item-not-found') {
      steers.done(queued)
      throw error
    }
    steers.setStatus(queued, 'unconfirmed')
    throw uncertainQueueSteer()
  }
  steers.removed(queued)
  // 原生接纳与回执可能分开，拟标题仍由原生历史确认。
  scheduleTitle(thread, item.clientUserMessageId, expectedTurnId, true)
  let result
  try {
    result = await steerTurn(request, { threadId, input: item.input, clientUserMessageId: item.clientUserMessageId, expectedTurnId })
  } catch (error) {
    if (!explicitlyRejected(error)) {
      steers.setStatus(queued, 'unconfirmed')
      throw uncertainQueueSteer()
    }
    await restoreQueuedSteer(request, steers, queued)
    if (error.data?.reason === 'steer-unavailable') throw conflict('turn-unavailable', '原插话轮次已结束或发生变化。')
    throw error
  }
  steers.done(queued)
  return result
}

// 冷恢复可能领取旧队列，应用默认设置也会写入线程。准备前和入队前都核对用户是否已接管。
export async function checkIdleTarget(rpc, threadId, expectedIdleTurnId, steers, initial, retryFailed = false) {
  const [thread, last, queue] = await Promise.all([
    initial ?? addressableThread(rpc, threadId), readLatestTurn(rpc, threadId, 'summary'), steers.read(rpc, threadId),
  ])
  // 仅首次核对允许冷线程。thread/read 此时可能省略归档位。
  const available = thread.status?.type === 'idle' || (initial?.status?.type === 'notLoaded' && !await isArchived(rpc, threadId))
    || (retryFailed && thread.status?.type === 'systemError' && last?.status === 'failed')
  if (!available || (last?.id ?? null) !== expectedIdleTurnId || last?.status === 'inProgress'
    || queue.data.length || queue.steers.length) {
    throw conflict('turn-unavailable', '会话或待发队列已变化，已停止自动操作。')
  }
}

/** 普通发送与压缩后发送共用运行时、引用解析和入队回执。调用方持有线程提交顺序。 */
export function createPromptActions(socketPath, permissions, enablePlan, steers, scheduleTitle, models) {
  // 带会话引用的续作需要在压缩恢复冷线程时就装载工具。热线程无法靠再次恢复补装。
  async function prepare(rpc, thread, fields, parts, signal, creationPermission, steering = false) {
    const references = hasThreadReferences(parts, thread.id)
    const taskConfig = references && thread.status?.type === 'notLoaded'
      ? await threadTaskToolsConfig(socketPath, signal, models?.directory) : undefined
    const ready = await submissionRuntime(rpc, thread, fields, signal, permissions,
      steering ? undefined : models, taskConfig, creationPermission)
    if (references) await requireThreadReadTool(rpc, thread.id)
    return ready
  }

  async function send(threadId, fields, parts, signal, write, creationPermission) {
    const { clientUserMessageId, mode, expectedTurnId, planMode, expectedIdleTurnId } = fields
    const reportQueuedForLater = fields.reportQueuedForLater === true
    const end = permissions?.holdCreation?.(threadId)
    try {
      return await withCodexReader(socketPath, signal, async rpc => {
        const thread = await submissionThread(rpc, threadId, fields, permissions)
        if (expectedIdleTurnId !== undefined) await checkIdleTarget(rpc, threadId, expectedIdleTurnId, steers, thread)
        const steering = thread.status?.type === 'active' && mode === 'steer' && expectedTurnId && !fields.modelDraft
        const { runtime, permission } = await prepare(rpc, thread, fields, parts, signal, creationPermission, steering)
        if (planMode && !(await enablePlan(threadId, signal)).confirmed) {
          throw conflict('plan-mode-unconfirmed', 'Codex 尚未确认计划模式，请重试。')
        }
        const input = prepareThreadReferences(await resolveInputSkills(rpc, parts, () => runtime.cwd ?? thread.cwd), threadId)
        const params = { threadId, input, clientUserMessageId }
        if (runtime.status?.type === 'active' && mode === 'steer' && expectedTurnId) {
          scheduleTitle(runtime, clientUserMessageId, expectedTurnId, true)
          try {
            const result = await steerTurn(rpc, { ...params, expectedTurnId })
            return permission ? { ...result, permission } : result
          } catch (error) {
            if (error.data?.reason !== 'steer-unavailable') throw error
            // 插话退回普通待发时，才需要为下一轮应用默认值。
            if (steering) await submissionRuntime(rpc, await addressableThread(rpc, threadId), {}, signal, permissions, models)
          }
        }
        if (expectedIdleTurnId !== undefined) await checkIdleTarget(rpc, threadId, expectedIdleTurnId, steers)
        const result = await (write ? write(rpc, 'thread/queue/add', params) : rpc('thread/queue/add', params)).catch(error => {
          if (!explicitlyRejected(error)) scheduleTitle(thread, clientUserMessageId)
          throw error
        })
        const queuedId = result.queuedSubmission?.id
        const { started, ...receipt } = queuedId ? await startOnlyQueuedMessage(rpc, threadId, queuedId, reportQueuedForLater) : {}
        scheduleTitle(thread, clientUserMessageId, started?.turn?.id)
        if (thread.status?.type === 'notLoaded' || (write && started)) await waitForThreadActivity(rpc, threadId, signal)
        return { ...result, ...receipt, ...(permission && { permission }), ...(planMode && { planMode }) }
      })
    } finally {
      end?.()
    }
  }
  return { prepare, send }
}

/** 只接受网页原生输入控件需要的字段，线程配置和审批策略始终由 Codex 决定。 */
export function createConversationActionRoute(socketPath, ownerSignal, submit = createThreadSubmissionQueue(), permissions,
  openProject = createProjectOpener(), enablePlan, steers = createQueuedSteers(), resolveFile,
  submitFirst = createFirstSubmission(socketPath, submit, permissions, openProject),
  scheduleTitle = createThreadTitles(socketPath, ownerSignal, submit).schedule, models,
  { send: sendPrompt } = createPromptActions(socketPath, permissions, enablePlan, steers, scheduleTitle, models)) {
  async function recoverPrompt(rpc, thread, clientUserMessageId, reportQueuedForLater) {
    const result = await findThreadSubmission(rpc, thread.id, clientUserMessageId)
    const { queuedSubmission, turn } = result ?? {}
    if (queuedSubmission) {
      const { started, ...receipt } = await startOnlyQueuedMessage(rpc, thread.id, queuedSubmission.id, reportQueuedForLater)
      scheduleTitle(thread, clientUserMessageId, started?.turn?.id)
      return { queuedSubmission, ...receipt }
    }
    if (turn) scheduleTitle(thread, clientUserMessageId, turn.id)
    return result
  }

  return {
    path: '/api/codex/conversation-action',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!isJsonRequest(request)) return json({ error: '只接受 JSON 请求。' }, 415)
      const fields = await readJsonBody(request)
      const signal = requestSignal(request, ownerSignal)
      const { action, threadId, cwd, mode, input, clientUserMessageId, expectedTurnId, turnId } = fields ?? {}
      try {
        if (action === 'project') {
          if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw badRequest('请选择绝对路径的工作目录。')
          return json(await withCodexReader(socketPath, signal, rpc => openProject(rpc, cwd)))
        }
        if (!['prompt', 'cancel', 'queue'].includes(action)) throw badRequest('无效的会话操作。')
        required(threadId, '缺少 Codex 线程 ID。')
        const local = isLocalSessionId(threadId)
        if (local ? action !== 'prompt' : fields.newSession !== undefined) throw badRequest('无效的新会话操作。')
        if (action === 'prompt') {
          if (mode !== 'queue' && mode !== 'steer') throw badRequest('无效的发送方式。')
          if (fields.expectedIdleTurnId !== undefined
            && (local || fields.worktree !== undefined || fields.unarchive === true || mode !== 'queue')) {
            throw badRequest('自动反馈只能投递到原有的未归档会话队列。')
          }
          const planMode = fields.planMode
          if (planMode !== undefined && (planMode !== 'plan' || mode !== 'queue' || !enablePlan)) throw badRequest('无效的计划提交。')
          const parts = promptInput(input, threadId, resolveFile)
          required(clientUserMessageId, '缺少消息 ID。')
          if (local || fields.worktree !== undefined) {
            if (mode !== 'queue') throw badRequest('新会话的首条消息需要启动轮次。')
            return json(await submitFirst(fields, parts, signal,
              (thread, write, creationPermission) => sendPrompt(thread.id, fields, parts, signal, write, creationPermission),
              (rpc, thread, id) => recoverPrompt(rpc, thread, id, fields.reportQueuedForLater === true)))
          }
          if (mode === 'steer' && expectedTurnId !== undefined) required(expectedTurnId, '当前轮次 ID 无效。')
          return json(await submit(threadId, () => sendPrompt(threadId, fields, parts, signal)))
        }
        if (action === 'cancel') {
          required(turnId, '缺少当前轮次 ID。')
          return json(await withCodexReader(socketPath, signal, async rpc => {
            await requireActiveThread(rpc, threadId)
            return rpc('turn/interrupt', { threadId, turnId })
          }))
        }
        const { operation } = fields
        const keepsRunning = operation === 'steer' || operation === 'restore-steer'
        const run = () => {
          signal.throwIfAborted()
          // 原生取走消息之后由 Host 跟到回执，切换视图或取消网页请求不提前关闭连接。
          return withCodexReader(socketPath, keepsRunning ? ownerSignal : signal, rpc => operation === 'start'
            ? startQueued(rpc, threadId, fields, signal, permissions, scheduleTitle, steers, socketPath, models)
            : queueAction(rpc, threadId, fields, steers, scheduleTitle))
        }
        return json(await (operation !== 'list' ? submit(threadId, run) : run()))
      } catch (error) {
        if (error instanceof CodexRpcError) {
          const { reason, newSessionRecovery, worktreeRecovery } = error.data ?? {}
          const status = reason === 'request-too-large' ? 413 : reason ? 409 : worktreeRecovery ? 503
            : error.code === -32600 || error.code === -32602 ? 400 : 502
          return json({ error: error.message, reason, worktreeRecovery, newSessionRecovery }, status)
        }
        return json({ error: '无法连接 Codex App Server。' }, 503)
      }
    },
  }
}
