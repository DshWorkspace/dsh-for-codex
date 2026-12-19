import { clearTimeout, setTimeout } from 'node:timers'
import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'
import { CodexRpcError, openCodexReader, withCodexReader } from './app-server.mjs'
import { promptInput, submissionRuntime, validateSubmissionSettings } from './conversation-actions.mjs'
import { createCompactFollowups } from './compact-followups.mjs'
import { isLocalSessionId } from '../shared/local-session.js'
import { readLatestTurn } from './live-history.mjs'
import { addressableThread, isArchived, readConversationQueue, resumeThread, unarchiveForSubmission, waitForThreadActivity } from './thread-runtime.mjs'
import { isPlanMode, planModeOf } from '../shared/plan-mode.js'

const goalActions = new Set(['goal-create', 'goal-edit', 'goal-pause', 'goal-resume', 'goal-clear'])

function requiredText(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new CodexRpcError({ code: -32602, message })
  return value.trim()
}

function conflict(message) {
  throw new CodexRpcError({ code: -32600, message })
}

function reviewTarget(target) {
  const { type, branch, sha, instructions } = target ?? {}
  if (type === 'uncommittedChanges') return { type }
  if (type === 'baseBranch') return { type, branch: requiredText(branch, '请输入审查基准分支。') }
  if (type === 'commit') return { type, sha: requiredText(sha, '请输入要审查的提交 ID。'), title: null }
  if (type === 'custom') return { type, instructions: requiredText(instructions, '请输入审查要求。') }
  throw new CodexRpcError({ code: -32602, message: '无效的审查目标。' })
}

/** 浏览计划模式选项只读取 Codex 原生目录。 */
export async function readPlanModes(request) {
  const { data } = await request('collaborationMode/list', {})
  return [...new Set(data.map(({ mode }) => mode).filter(isPlanMode))]
}

async function readCommandThread(request, threadId, unarchive, validateSettings) {
  const thread = await addressableThread(request, threadId, unarchive)
  if (validateSettings) await validateSettings(thread)
  if (unarchive) return unarchiveForSubmission(request, thread)
  // 冷线程的 thread/read 可以省略归档位，目录才是原生归档状态的依据。
  if (thread.status?.type === 'notLoaded' && await isArchived(request, threadId)) conflict('请先取消归档再执行此命令。')
  return thread
}

async function checkColdQueue(request, thread) {
  // 冷恢复可能直接领取已有待发项，明确把队列的处理留给发起该操作的用户。
  if (thread.status?.type === 'notLoaded' && (await readConversationQueue(request, thread.id)).length) {
    conflict('请先处理当前会话的待发队列。')
  }
}

async function resumeForCommand(request, thread, onResume) {
  await checkColdQueue(request, thread)
  return resumeThread(request, thread, onResume)
}

async function startCommandTurn(request, thread, action, target, signal, prepare, write = request) {
  const threadId = thread.id
  const last = action === 'compact' && await readLatestTurn(request, threadId, 'notLoaded')
  // App Server 在压缩失败后保持 systemError，仍允许用户在已结束的失败轮次后重试。
  const ready = status => status === 'idle' || (status === 'systemError' && last?.status === 'failed')
  if (!ready(thread.status?.type) && thread.status?.type !== 'notLoaded') conflict('请在当前轮次结束后执行此命令。')
  if (action === 'compact' && !last) conflict('此会话还没有可压缩的历史。')
  await prepare()
  // 恢复响应可能先于原生队列或目标调度，开始命令前重新读取运行状态。
  if (!ready((await addressableThread(request, threadId)).status?.type)) conflict('请在当前轮次结束后执行此命令。')
  const result = action === 'compact' ? await write('thread/compact/start', { threadId })
    : await write('review/start', { threadId, target })
  await waitForThreadActivity(request, threadId, signal)
  return result
}

function goalUpdate({ action, objective, tokenBudget, expectedGoal }) {
  if (expectedGoal !== undefined || action === 'goal-edit' || action === 'goal-clear') {
    requiredText(expectedGoal?.objective, '请先确认要操作的目标。')
    // 清除兼容先前只提交目标正文的网页。
    if ((action !== 'goal-clear' || expectedGoal.createdAt !== undefined) && !Number.isSafeInteger(expectedGoal.createdAt)) {
      throw new CodexRpcError({ code: -32602, message: '缺少有效的目标创建时间。' })
    }
  }
  if (action === 'goal-clear') return
  if (action === 'goal-edit') return { objective: requiredText(objective, '请输入目标内容。') }
  if (action !== 'goal-create') return { status: action === 'goal-pause' ? 'paused' : 'active' }
  if (tokenBudget !== undefined && (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1)) {
    throw new CodexRpcError({ code: -32602, message: 'Token 预算必须是正整数。' })
  }
  return { status: 'active', objective: requiredText(objective, '请输入目标内容。'),
    ...((tokenBudget !== undefined || expectedGoal) && { tokenBudget: tokenBudget ?? null }) }
}

async function updateGoal(request, threadId, fields, update, signal, permissions, models, write = request, selectMode, creationPermission) {
  const { action, expectedGoal, unarchive, modelDraft, permissionDraft } = fields
  const hasDraft = action === 'goal-create' && (modelDraft !== undefined || permissionDraft !== undefined)
  const thread = await readCommandThread(request, threadId, unarchive === true,
    hasDraft && (current => validateSubmissionSettings(request, current, fields, permissions)))
  async function readCurrentGoal() {
    const { goal } = await request('thread/goal/get', { threadId })
    if (action === 'goal-clear' && !goal) return goal
    // 确认只适用于当时看到的目标。其他客户端可能在此期间移除或替换它。
    if (expectedGoal && (goal?.objective !== expectedGoal.objective
      || (expectedGoal.createdAt !== undefined && goal.createdAt !== expectedGoal.createdAt))) {
      conflict('目标已变化，请核对新的目标后重新确认。')
    }
    if ((action === 'goal-create' && goal && !expectedGoal) || (action === 'goal-pause' && goal?.status !== 'active')
      || (action === 'goal-resume' && !['paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal?.status))) {
      conflict('目标状态已变化，请重新查看。')
    }
    return goal
  }

  const goal = await readCurrentGoal()
  if (action === 'goal-clear') {
    if (goal) await request('thread/goal/clear', { threadId, origin: 'user' })
    return { goal: null }
  }

  let permission
  const prepare = update.status === 'active'
  if (prepare) {
    await checkColdQueue(request, thread)
    const ready = await submissionRuntime(request, thread, action === 'goal-create' ? fields : {}, signal, permissions, models, undefined, creationPermission)
    permission = ready.permission
  }
  await selectMode?.()
  if (prepare || selectMode) await readCurrentGoal()
  // 一次原生写入更新目标与预算，并以 Codex 返回的阶段和用量为准。
  const result = await write('thread/goal/set', { threadId, origin: 'user', ...update })
  return { goal: result.goal, ...(permission && { permission }) }
}

export async function selectPlanMode(socketPath, signal, threadId, mode, unarchive, observeDraftSettings) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const confirmed = Promise.withResolvers()
  function confirm(settings) {
    if (planModeOf(settings) === mode) confirmed.resolve(true)
  }
  const connection = await openCodexReader(socketPath, deadline, ({ method, params }) => {
    if (method === 'thread/settings/updated' && params?.threadId === threadId) confirm(params.threadSettings)
  })
  let stop
  let timeout
  try {
    const request = connection.request
    if (!(await readPlanModes(request)).includes(mode)) conflict('Codex 未提供这个协作模式。')
    const thread = await readCommandThread(request, threadId, unarchive)
    let draftSettings
    stop = observeDraftSettings(threadId, settings => {
      draftSettings = settings
      confirm(settings)
    })
    let settings
    let runtime = await resumeForCommand(request, thread, (_, resumed) => { settings = resumed })
    // 已写入历史的热会话可临时加入，获取这次显式设置的原生确认。空白线程仍可提交设置。
    if (!settings && !stop && await readLatestTurn(request, threadId, 'notLoaded')) {
      settings = await request('thread/resume', { threadId, excludeTurns: true })
      runtime = settings.thread
    }
    if (planModeOf(settings ?? draftSettings ?? runtime) === mode) return { mode, confirmed: true }
    // 线程刚确认的模型选择可能还未进入创建连接的旧设置快照。
    const model = settings?.model ?? runtime.model ?? draftSettings?.model
    const effort = settings?.reasoningEffort ?? runtime.reasoningEffort ?? draftSettings?.effort ?? draftSettings?.reasoningEffort ?? null
    await request('thread/settings/update', { threadId, collaborationMode: { mode, settings: {
      model: requiredText(model, 'Codex 尚未提供当前会话的模型。'), reasoning_effort: effort, developer_instructions: null,
    } } })
    // 0.171.0 的设置响应在应用完成后返回。没有可附加连接的空白线程以此确认。
    if (!settings && !stop) return { mode, confirmed: true }
    const changed = await Promise.race([confirmed.promise, connection.closed.then(() => false),
      new Promise(resolve => { timeout = setTimeout(resolve, 5_000, false) })])
    return { mode, confirmed: changed }
  } finally {
    clearTimeout(timeout)
    stop?.()
    connection.close()
  }
}

/** 各命令通过同一个会话提交顺序转成明确的原生操作。 */
export function createCommandActionRoute(socketPath, ownerSignal, submit, permissions, submitFirst, models,
  steers, resolveFile, prompts, available) {
  const followups = createCompactFollowups(socketPath, ownerSignal, submit, models?.directory, steers,
    (rpc, record, signal, write) => runCommand(rpc, record.threadId, { ...record.settings, action: 'compact' },
      record.input, signal, write), prompts.send, available)
  // 普通命令和新草稿首发在同一位置校验并应用模型，重试沿用首发的写入回执。
  async function runCommand(rpc, id, fields, input, signal, write, selectMode, creationPermission) {
    if (goalActions.has(fields.action)) {
      return updateGoal(rpc, id, fields, input, signal, permissions, models, write, selectMode, creationPermission)
    }
    const thread = await readCommandThread(rpc, id, fields.unarchive === true,
      current => validateSubmissionSettings(rpc, current, fields, permissions))
    let permission
    const result = await startCommandTurn(rpc, thread, fields.action, input, signal, async () => {
      await checkColdQueue(rpc, thread)
      const ready = await prompts.prepare(rpc, thread, fields, fields.action === 'compact' ? input : undefined, signal, creationPermission)
      permission = ready.permission
      await selectMode?.()
    }, write)
    return { ...result, ...(permission && { permission }) }
  }

  function runFirstCommand(fields, input, signal) {
    const { action, planMode } = fields
    const isGoal = action === 'goal-create'
    return submitFirst(fields, input, signal, (target, writeNative, creationPermission) =>
      withCodexReader(socketPath, signal, async rpc => {
        const mode = planMode && (isGoal ? 'default' : planMode)
        const selectMode = mode && (async () => {
          const { confirmed } = await selectPlanMode(socketPath, signal, target.id, mode, false, permissions.observeDraftSettings)
          if (!confirmed) conflict('Codex 尚未确认协作模式。')
        })
        const write = (method, params) => writeNative(rpc, method, params)
        return runCommand(rpc, target.id, fields, input, signal, write, selectMode, creationPermission)
      }),
    // 原生审查没有客户端提交 ID，连接丢失后应在目标线程中核对。
    isGoal ? async (rpc, thread) => {
      const { goal } = await rpc('thread/goal/get', { threadId: thread.id })
      if (goal?.objective === input.objective && (goal.tokenBudget ?? null) === (input.tokenBudget ?? null)) return { goal }
    } : undefined)
  }

  return {
    watchCompact: followups.watch,
    path: '/api/codex/command-action', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const signal = requestSignal(request, ownerSignal)
      try {
        if (!isJsonRequest(request)) {
          return json({ error: '只接受 JSON 请求。' }, 415)
        }
        const fields = await readJsonBody(request)
        const { action, mode, unarchive } = fields ?? {}
        const threadId = requiredText(fields?.threadId, '缺少 Codex 线程 ID。')
        const local = isLocalSessionId(threadId)
        if (local ? action !== 'goal-create' && action !== 'review' : fields.newSession !== undefined) {
          return json({ error: '无效的新会话命令。' }, 400)
        }
        if (action === 'compact-cancel' || action === 'compact-retry' || action === 'compact-status'
          || (action === 'compact' && fields.input !== undefined)) {
          const input = action === 'compact' ? promptInput(fields.input, threadId, resolveFile) : undefined
          if (action !== 'compact-status') requiredText(fields.clientUserMessageId, '缺少消息 ID。')
          return json(await submit(threadId, () => followups.handle(threadId, fields, input, signal, rpc =>
            readCommandThread(rpc, threadId, unarchive === true,
              current => validateSubmissionSettings(rpc, current, fields, permissions)))))
        }
        if (action === 'plan') {
          if (!isPlanMode(mode)) return json({ error: '无效的协作模式。' }, 400)
          return json(await submit(threadId, () => selectPlanMode(socketPath, signal, threadId, mode, unarchive === true, permissions.observeDraftSettings)))
        }
        if (action === 'goal-unarchive' && unarchive === true) {
          return json(await submit(threadId, () => withCodexReader(socketPath, signal, async rpc => {
            await readCommandThread(rpc, threadId, true)
            return rpc('thread/goal/get', { threadId })
          })))
        }
        const isGoal = goalActions.has(action)
        if (!isGoal && action !== 'compact' && action !== 'review') return json({ error: '无效的命令。' }, 400)
        const input = isGoal ? goalUpdate(fields) : action === 'review' ? reviewTarget(fields.target) : undefined
        if (local) return json(await runFirstCommand({ ...fields, threadId }, input, signal))
        return json(await submit(threadId, async () => {
          if (action === 'compact') await followups.requireEmpty(threadId)
          return withCodexReader(socketPath, signal, rpc => runCommand(rpc, threadId, fields, input, signal))
        }))
      } catch (error) {
        if (error instanceof CodexRpcError) {
          const { reason, newSessionRecovery } = error.data ?? {}
          return json({ error: error.message, ...(reason && { reason }), ...(newSessionRecovery && { newSessionRecovery }) },
            error.code === -32602 ? 400 : error.code === -32600 ? 409 : 502)
        }
        return json({ error: '无法连接 Codex App Server。' }, 503)
      }
    },
  }
}
