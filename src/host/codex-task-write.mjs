import { delegatedPrompt, historyPaginationUnsupported, readTaskTurnPage, taskErrorMessage } from './codex-task-read.mjs'
import { canonicalThreadId, waitForThreadActivity } from './thread-runtime.mjs'
import { threadModelOptions } from './model-preferences.mjs'

const sandboxModes = new Map([
  ['dangerFullAccess', 'danger-full-access'], ['readOnly', 'read-only'], ['workspaceWrite', 'workspace-write'],
])

function requireTitle(title) {
  if (!title.trim()) throw new Error('title must not be empty')
}

function delegationInput(callerId, prompt) {
  if (!prompt.trim()) throw new Error('prompt must not be empty')
  const wrapped = delegatedPrompt(callerId, prompt)
  if (Buffer.byteLength(prompt) > 1000 || Buffer.byteLength(wrapped) > 1256) {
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
    model: selection?.model, effort: selection?.reasoningEffort, sandboxPolicy,
  })
  if (turn?.status === 'inProgress') await waitForThreadActivity(request, threadId, signal)
}

/** 独立任务继承工作区和审批设置，用户指定的模型优先于 Profile 和调用者模型。 */
export async function createTask(request, { prompt, title, model }, caller, config, signal, models) {
  const output = delegationInput(caller.threadId, prompt)
  if (title !== undefined) requireTitle(title)
  const { thread: source } = await request('thread/read', { threadId: caller.threadId })
  if (source.ephemeral) throw new Error('ephemeral tasks cannot create inspectable background tasks')
  const effective = await resumeSettings(request, source)
  const { activePermissionProfile, sandbox: sandboxPolicy, serviceTier, runtimeWorkspaceRoots, approvalPolicy, approvalsReviewer } = effective
  const permissions = activePermissionProfile?.id
  const sandbox = permissions ? undefined : sandboxModes.get(sandboxPolicy?.type)
  if (!permissions && !sandbox) throw new Error('Cannot inherit the source sandbox without a permission profile')
  const selection = model ? { model } : await models?.get()
  const { thread } = await withHistoryFallback(request, 'thread/start', {
    model: effective.model, modelProvider: source.modelProvider, ...threadModelOptions(selection, config),
    cwd: source.cwd, projectId: source.projectId ?? undefined,
    ephemeral: false, historyMode: source.historyMode === 'paginated' ? 'paginated' : undefined,
    serviceTier, runtimeWorkspaceRoots, approvalPolicy, approvalsReviewer, permissions, sandbox,
  }, 'historyMode', undefined)
  if (model) await models?.remember(thread.id)
  if (title !== undefined) {
    try {
      await request('thread/name/set', { threadId: thread.id, name: title.trim() })
    } catch (error) {
      console.error(`Could not set background task title (${thread.id}): ${taskErrorMessage(error)}`)
    }
  }
  await startDelegatedTurn(request, thread.id, 'create_thread', output, undefined, permissions ? undefined : sandboxPolicy, signal)
  return { threadId: thread.id }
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
  const { thread: fork } = await withHistoryFallback(request, 'thread/fork', {
    threadId, beforeTurnId, ephemeral: Boolean(thread.ephemeral), excludeTurns: thread.historyMode === 'paginated',
    ...threadModelOptions(await models?.get(), config),
  }, 'excludeTurns', false)
  return { environment: { type: 'same-directory' }, sourceThreadId: threadId, threadId: fork.id,
    continuation: 'The fork contains completed history only. If the source thread was running, the active turn and unfinished response are not in the child. Send a follow-up message to threadId only if the task requires work to continue there.' }
}

/** 目标会话加载后由 App Server 自行决定启动新轮次或接纳到当前轮次。 */
export async function sendToTask(request, { threadId, prompt, model }, caller, config, signal, models) {
  const output = delegationInput(caller.threadId, prompt)
  const { thread } = await request('thread/read', { threadId })
  const selection = model ? { model } : await models?.get(thread)
  // 已加载的空会话尚无 rollout，直接使用当前运行时。检查期间由其他客户端恢复的会话同样如此。
  if (thread.status?.type === 'notLoaded') {
    const { thread: current } = await request('thread/read', { threadId })
    if (current.status?.type === 'notLoaded') await resumeSettings(request, current, config, selection)
  }
  await startDelegatedTurn(request, threadId, 'send_message_to_thread', output, selection, undefined, signal)
  if (model) await models?.remember(thread.id)
  return { threadId }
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
