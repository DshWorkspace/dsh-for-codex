import { isDeepStrictEqual } from 'node:util'
import { requireProfile } from './permissions.mjs'
import { historyPaginationUnsupported, readTaskTurnPage, taskErrorMessage } from './codex-task-read.mjs'
import { delegatedPrompt } from '../shared/codex-delegation.js'
import { canonicalThreadId, waitForThreadActivity } from './thread-runtime.mjs'
import { threadModelOptions } from './model-preferences.mjs'
import { submissionModel } from './models.mjs'

const sandboxModes = new Map([
  ['dangerFullAccess', 'danger-full-access'], ['readOnly', 'read-only'], ['workspaceWrite', 'workspace-write'],
])

function requireTitle(title) {
  if (!title.trim()) throw new Error('title must not be empty')
}

function delegationInput(callerId, prompt, extended) {
  if (!prompt.trim()) throw new Error('prompt must not be empty')
  const wrapped = delegatedPrompt(callerId, prompt)
  if (!extended && (Buffer.byteLength(prompt) > 1000 || Buffer.byteLength(wrapped) > 1256)) {
    throw new Error('prompt exceeded the maximum context budget')
  }
  return wrapped
}

/** 仅在原生协议明确拒绝分页字段时回退，避免网络故障后重做写入。 */
async function withHistoryFallback(request, method, params, field, legacyValue) {
  try {
    return await request(method, params)
  } catch (error) {
    if (params[field] && historyPaginationUnsupported(error)) {
      return request(method, { ...params, [field]: legacyValue })
    }
    throw error
  }
}

function resumeSettings(request, thread, config, selection) {
  return withHistoryFallback(request, 'thread/resume', {
    threadId: thread.id, excludeTurns: thread.historyMode === 'paginated', ...threadModelOptions(selection, config, thread),
  }, 'excludeTurns', false)
}

async function startDelegatedTurn(request, threadId, name, output, selection, sandboxPolicy, signal) {
  // App Server 将原生委派标记识别为后台任务输入，并将其用于任务摘要。工具输入保留工具权限。
  const { turn } = await request('turn/start', {
    threadId, input: [], toolOutput: { name, namespace: 'codex_tui', output },
    model: selection?.model, effort: selection?.reasoningEffort, serviceTier: selection?.serviceTier, sandboxPolicy,
  })
  if (turn?.status === 'inProgress') await waitForThreadActivity(request, threadId, signal)
  return turn
}

/** 独立任务继承工作区和审批设置，用户指定的模型优先于 Profile 和调用者模型。 */
export async function createTask(request, { prompt, title, model }, caller, config, signal, models, delegation) {
  const output = delegationInput(caller.threadId, prompt, delegation)
  if (title !== undefined) requireTitle(title)
  const source = delegation?.source ?? (await request('thread/read', { threadId: caller.threadId })).thread
  if (source.ephemeral) throw new Error('ephemeral tasks cannot create inspectable background tasks')
  const effective = await resumeSettings(request, source)
  const { activePermissionProfile, sandbox: sandboxPolicy, serviceTier, runtimeWorkspaceRoots, approvalPolicy, approvalsReviewer } = effective
  const permissions = activePermissionProfile?.id
  const sandbox = permissions ? undefined : sandboxModes.get(sandboxPolicy?.type)
  if (!permissions && !sandbox) throw new Error('Cannot inherit the source sandbox without a permission profile')
  const cwd = delegation?.cwd ?? source.cwd
  const moved = cwd !== source.cwd
  const actualCwd = effective.cwd ?? effective.thread?.cwd
  if (delegation && actualCwd && actualCwd !== source.cwd) throw new Error('调用会话目录已变化，请重新派发。')
  if (moved && permissions) await requireProfile(request, cwd, permissions)
  if (moved && !permissions && sandboxPolicy?.writableRoots?.length) {
    throw new Error('源沙箱包含路径专属写入授权，无法在其他目录等价继承。')
  }
  const chosen = delegation ? await delegation.select(effective) : model ? { model } : await models?.get()
  // 新委派保留调用者速度，换目录或模型时按目标目录核对，不能带入不受支持的档位。
  const selection = await submissionModel(request, { ...chosen, serviceTier }, undefined, { ...source, model: effective.model }, cwd)
  delegation?.starting()
  const started = await withHistoryFallback(request, 'thread/start', {
    model: effective.model, modelProvider: source.modelProvider, ...threadModelOptions(selection, config),
    cwd, projectId: moved && !delegation.worktree ? undefined : source.projectId ?? undefined,
    ephemeral: false, historyMode: source.historyMode === 'paginated' ? 'paginated' : undefined,
    runtimeWorkspaceRoots: moved ? undefined : runtimeWorkspaceRoots, approvalPolicy, approvalsReviewer, permissions, sandbox,
  }, 'historyMode', undefined)
  const { thread } = started
  if (delegation) {
    delegation.created('codex:' + thread.id, {
      cwd, model: selection.model, provider: selection.provider, effort: selection.reasoningEffort,
      permission: permissions ?? sandbox, approvalPolicy, approvalsReviewer,
    })
    // 预设可能被项目配置或托管策略重写。空线程可供核对，但不能继续投递到错误的环境。
    if (thread.cwd !== cwd || thread.ephemeral || (started.model ?? thread.model) !== selection.model
      || thread.modelProvider !== selection.provider
      || (selection.reasoningEffort && (started.reasoningEffort ?? thread.reasoningEffort) !== selection.reasoningEffort)
      || !isDeepStrictEqual(started.approvalPolicy, approvalPolicy)
      || !isDeepStrictEqual(started.approvalsReviewer, approvalsReviewer)
      || (permissions && started.activePermissionProfile?.id !== permissions)
      || (sandboxPolicy?.type && started.sandbox?.type !== sandboxPolicy.type)) {
      throw new Error('原生目录、模型、权限或审批设置与请求不符，已停止首次投递。')
    }
  }
  if (model || delegation) await models?.remember(thread.id)
  if (title !== undefined) {
    try {
      await request('thread/name/set', { threadId: thread.id, name: title.trim() })
    } catch (error) {
      console.error(`Could not set background task title (${thread.id}): ${taskErrorMessage(error)}`)
    }
  }
  delegation?.submitting()
  const turn = await startDelegatedTurn(request, thread.id, 'create_thread', output, undefined, permissions ? undefined : sandboxPolicy, signal)
  if (delegation && (!turn?.id || ['failed', 'interrupted'].includes(turn.status))) throw new Error('Codex 尚未确认启动委派轮次。')
  return { threadId: thread.id, ...(delegation && { turnId: turn.id }) }
}

/** 原生 fork 的排除边界指向调用者这次工具所在的轮次，其他活跃任务使用当前进行中轮次。 */
export async function forkTask(request, args, caller, config, _signal, models) {
  const threadId = args.threadId ?? caller.threadId
  const { thread } = await request('thread/read', { threadId })
  let beforeTurnId
  if (canonicalThreadId(threadId) === canonicalThreadId(caller.threadId)) {
    beforeTurnId = caller.turnId
    if (!beforeTurnId) throw new Error('missing calling turn metadata for fork_thread')
  } else if (thread.status?.type === 'active') {
    const { data } = await readTaskTurnPage(request, { threadId, limit: 1, itemsView: 'notLoaded' })
    if (data[0]?.status === 'inProgress') beforeTurnId = data[0].id
  }
  const selection = await submissionModel(request, await models?.get(), undefined, thread)
  const { thread: fork } = await withHistoryFallback(request, 'thread/fork', {
    threadId, beforeTurnId, ephemeral: Boolean(thread.ephemeral), excludeTurns: thread.historyMode === 'paginated',
    ...threadModelOptions(selection, config),
  }, 'excludeTurns', false)
  return { environment: { type: 'same-directory' }, sourceThreadId: threadId, threadId: fork.id,
    continuation: 'The fork contains completed history only. If the source thread was running, the active turn and unfinished response are not in the child. Send a follow-up message to threadId only if the task requires work to continue there.' }
}

/** 目标会话加载后由 App Server 自行决定启动新轮次或接纳到当前轮次。 */
export async function sendToTask(request, { threadId, prompt, model }, caller, config, signal, models, delegation) {
  const output = delegationInput(caller.threadId, prompt, delegation)
  const { thread } = await request('thread/read', { threadId })
  const selected = delegation ? await delegation.select(thread) : model ? { model } : undefined
  const defaults = await models?.get(thread)
  const selection = await submissionModel(request, defaults, selected, thread)
  // 已加载的空会话尚无 rollout，直接使用当前运行时。检查期间由其他客户端恢复的会话同样如此。
  if (thread.status?.type === 'notLoaded') {
    const { thread: current } = await request('thread/read', { threadId })
    if (current.status?.type === 'notLoaded') await resumeSettings(request, current, config, selection)
  }
  if (delegation) await delegation.beforeSend()
  const turn = await startDelegatedTurn(request, threadId, 'send_message_to_thread', output, selection, undefined, signal)
  if (selected) await models?.remember(thread.id)
  if (delegation && (!turn?.id || ['failed', 'interrupted'].includes(turn.status))) throw new Error('Codex 未确认接收新消息。')
  return { threadId, ...(delegation && { turnId: turn.id }) }
}

export async function renameTask(request, { threadId, title }, caller) {
  requireTitle(title)
  threadId ??= caller.threadId
  await request('thread/name/set', { threadId, name: title })
  return { threadId, title }
}

export async function archiveTask(request, { threadId, archived }, caller) {
  threadId ??= caller.threadId
  if (archived && canonicalThreadId(threadId) === canonicalThreadId(caller.threadId)) {
    throw new Error('cannot archive the calling task')
  }
  await request(archived ? 'thread/archive' : 'thread/unarchive', { threadId })
  return { threadId, archived }
}
