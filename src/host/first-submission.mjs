import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { CodexRpcError, withCodexReader } from './app-server.mjs'
import { codexTaskToolsConfig } from './codex-task-tools-config.mjs'
import { resolveWorktreeCwd, validateWorktreeSelection, worktreeConflict } from './git-worktrees.mjs'
import { addressableThread, canonicalThreadId, readConversationQueue, waitForSubmissionReceipt } from './thread-runtime.mjs'
import { readLatestTurn } from './live-history.mjs'
import { isLocalSessionId } from '../shared/local-session.js'
import { submissionModel, validateModelDraft } from './models.mjs'
import { threadModelOptions } from './model-preferences.mjs'
import { modelSelectionOf, withModelDefault } from '../shared/model-selection.js'
import { resolveWorkspacePaths } from './workspace-paths.mjs'

function invalid(message) {
  return new CodexRpcError({ code: -32602, message })
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function explicitlyRejected(error) {
  return error instanceof CodexRpcError && [-32600, -32601, -32602].includes(error.code)
}

function receiptOf({ goal, turn, reviewThreadId, queuedSubmission, queuedForLater, permission, planMode }) {
  return {
    ...(goal && { goal }), ...(turn?.id && { turn: { id: turn.id } }), ...(reviewThreadId && { reviewThreadId }),
    ...(queuedSubmission?.id && { queuedSubmission: {
      id: queuedSubmission.id, clientUserMessageId: queuedSubmission.clientUserMessageId,
    } }),
    ...(queuedForLater && { queuedForLater }), ...(permission && { permission }), ...(planMode && { planMode }),
  }
}

async function workspaceOf(attempt) {
  const { thread } = attempt
  if (thread) return { thread: attempt.nativeDraft ? { ...thread, blank: attempt.state !== 'accepted' } : thread,
    workspacePaths: await resolveWorkspacePaths([thread.cwd]) }
}

async function submissionConflict(attempt, changed = false) {
  const source = attempt.nativeDraft ? 'worktree' : 'new-session'
  return new CodexRpcError({ code: -32600,
    message: changed ? '首发内容已经变化，请先打开原生会话核对。' : '无法确认首次提交是否已送达，请打开目标会话核对或重试原请求。',
    data: { reason: source + (changed ? '-input-changed' : '-delivery-unconfirmed'),
      [attempt.nativeDraft ? 'worktreeRecovery' : 'newSessionRecovery']: await workspaceOf(attempt) },
  })
}

/** 现有空线程的工作目录和项目归属只能从原生线程取得。重试已经创建的目标时不再依赖旧草稿。 */
async function readNativeDraft(request, threadId) {
  const source = await addressableThread(request, threadId)
  if (source.status?.type !== 'idle' || source.historyMode !== 'paginated' || source.name || source.preview
    || (await readConversationQueue(request, threadId)).length || await readLatestTurn(request, threadId, 'notLoaded')) {
    throw worktreeConflict('worktree-draft-unavailable', '此草稿已不再适合启动工作树会话。')
  }
  return source
}

/** 网页占位和原生空草稿共用目标创建、首发去重与恢复。只有明确拒绝的写入可以再次出站。 */
export function createFirstSubmission(socketPath, submit, permissions, openProject, models, onDraftAccepted) {
  const attempts = new Map()

  async function createThread(attempt, source, worktree, modelDraft, permissionDraft, signal) {
    const { cwd, projectId } = source
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw invalid('工作目录不可用，请重新选择。')
    // 从原生空草稿切换到工作树时，手选随草稿迁移。普通分叉不经过这个入口。
    const inherited = attempt.nativeDraft && await models?.manualChoices(source.id)
    const inheritedTier = inherited?.serviceTier && permissions?.readDraftSettings(source.id)?.serviceTier
    const inheritedModel = inherited?.model || inheritedTier
      ? { ...(inherited?.model && modelSelectionOf(source)), ...(inheritedTier && { serviceTier: inheritedTier }) } : undefined
    const destination = worktree ? await resolveWorktreeCwd(cwd, worktree, signal) : cwd
    const create = async (rpc, retain) => {
      const defaults = await models?.get()
      const selectedModel = await submissionModel(rpc, withModelDefault(defaults ?? {}, inheritedModel), modelDraft, undefined, destination)
      const project = projectId ?? (worktree && (await openProject(rpc, cwd)).project.id)
      if (permissionDraft !== undefined) {
        if (!permissions) throw invalid('Codex 权限选择不可用。')
        await permissions.validateSelection(rpc, destination, permissionDraft)
      }
      const options = permissionDraft === undefined
        ? await permissions?.startOptions(rpc, destination) : { permissions: permissionDraft }
      const config = codexTaskToolsConfig(rpc.socketPath, models?.directory)
      signal.throwIfAborted()
      attempt.state = 'opening'
      const started = await rpc('thread/start', {
        cwd: destination, historyMode: 'paginated', ...(project && { projectId: project }), ...options,
        ...threadModelOptions(selectedModel, config),
      }).catch(error => {
        if (explicitlyRejected(error)) attempt.state = 'ready'
        throw error
      })
      attempt.thread = started.thread
      attempt.inheritedModel = inheritedModel
      attempt.permission = retain?.(started)
      attempt.state = 'ready'
    }
    if (permissions) await permissions.withThreadCreation(signal, create)
    else await withCodexReader(socketPath, signal, create)
  }

  return (fields, input, signal, execute, recover) => {
    const { action, threadId, clientUserMessageId, modelDraft, permissionDraft, planMode } = fields
    const { cwd, projectId } = fields.newSession ?? {}
    const nativeDraft = !isLocalSessionId(threadId)
    if (typeof clientUserMessageId !== 'string' || !clientUserMessageId.trim()) throw invalid('缺少提交 ID。')
    if (!nativeDraft && (typeof cwd !== 'string' || !isAbsolute(cwd))) throw invalid('请选择绝对路径的工作目录。')
    if (projectId !== undefined && (typeof projectId !== 'string' || !projectId.trim())) throw invalid('项目 ID 无效。')
    if (permissionDraft !== undefined && (typeof permissionDraft !== 'string' || !permissionDraft.trim())) {
      throw invalid('缺少 Codex 权限预设。')
    }
    if (fields.unarchive === true || (planMode !== undefined && planMode !== 'plan')) throw invalid('无效的新会话设置。')
    validateModelDraft(undefined, modelDraft)
    const worktree = fields.worktree === undefined ? undefined : validateWorktreeSelection(fields.worktree)
    if (nativeDraft && worktree?.id !== clientUserMessageId) throw invalid('工作树会话需要通过新会话的首条消息启动。')
    const target = digest([cwd, projectId, worktree, modelDraft?.provider, permissionDraft])
    const fingerprint = digest([action, input, planMode, modelDraft?.model, modelDraft?.reasoningEffort, modelDraft?.serviceTier, target])
    const key = JSON.stringify([canonicalThreadId(threadId), clientUserMessageId])
    return submit(threadId, async () => {
      signal.throwIfAborted()
      let attempt = attempts.get(key)
      if (attempt && attempt.state !== 'ready') {
        if (attempt.fingerprint !== fingerprint) throw await submissionConflict(attempt, true)
        if (attempt.state === 'accepted') return { ...attempt.receipt, ...await workspaceOf(attempt), clientUserMessageId }
        if (!attempt.thread || !recover) throw await submissionConflict(attempt)
      } else if (attempt?.target !== target) {
        if (attempt && nativeDraft) throw invalid('工作树选项已变化，请重新选择。')
        attempt = { target, nativeDraft, state: 'ready' }
      }
      attempts.set(key, attempt)
      const finish = async result => {
        attempt.receipt = receiptOf({ ...result, planMode: result.planMode ?? (action === 'prompt' ? planMode : undefined),
          permission: result.permission ?? attempt.permission })
        // 首发审查保留草稿，只有实际接续输入栏的首发才转交它的终端。
        if (!nativeDraft && action !== 'review') onDraftAccepted?.(threadId, attempt.thread.id)
        attempt.state = 'accepted'
        return { ...attempt.receipt, ...await workspaceOf(attempt), clientUserMessageId }
      }
      let end
      const recovering = attempt.state === 'writing'
      try {
        if (recovering) {
          // 原生队列不会按客户端 ID 去重。回执不明确时只查询原生记录。
          const result = await withCodexReader(socketPath, signal, rpc =>
            waitForSubmissionReceipt(signal, () => recover(rpc, attempt.thread, clientUserMessageId)))
          if (result) return await finish(result)
          throw new Error('原生记录暂未确认此次提交。')
        }
        attempt.fingerprint = fingerprint
        if (attempt.thread) {
          const { id } = attempt.thread
          await withCodexReader(socketPath, signal, rpc => rpc('thread/read', { threadId: id })).catch(error => {
            // 只有从未接纳提交的空线程可以在卸载后重新创建。
            if (!(error instanceof CodexRpcError) || !/not loaded|not found|no rollout|does not exist/i.test(error.message)) throw error
            attempt.thread = undefined
            attempt.permission = undefined
          })
        }
        if (!attempt.thread) {
          const source = nativeDraft ? await withCodexReader(socketPath, signal, rpc => readNativeDraft(rpc, threadId))
            : fields.newSession
          await createThread(attempt, source, worktree, modelDraft, permissionDraft, signal)
        }
        if (attempt.inheritedModel) await models.remember(attempt.thread.id, undefined, attempt.inheritedModel)
        end = permissions?.holdCreation(attempt.thread.id)
        const write = async (rpc, method, params) => {
          attempt.permission = permissions?.readDraftPermission(attempt.thread.id) ?? attempt.permission
          attempt.state = 'writing'
          try {
            return await rpc(method, params)
          } catch (error) {
            if (explicitlyRejected(error)) attempt.state = 'ready'
            throw error
          }
        }
        return await finish(await submit(attempt.thread.id, () => execute(attempt.thread, write, attempt.permission)))
      } catch (error) {
        // 保留工作树客户端原有的首次断线响应，后续重试都只查询同一次提交。
        if (nativeDraft && !recovering && attempt.state === 'writing') {
          throw new CodexRpcError({ code: -32603, message: '无法确认工作树消息的投递结果。可重试原消息或打开目标会话检查。',
            data: { worktreeRecovery: await workspaceOf(attempt) } })
        }
        if (attempt.state === 'opening' || attempt.state === 'writing') throw await submissionConflict(attempt)
        throw error
      } finally {
        if (attempt.thread) permissions?.releaseCreation(attempt.thread.id)
        end?.()
        // 已有原生目标或写入结果未明时，丢弃记录会让旧请求再次创建线程或执行首发。
        if (attempt.state === 'ready' && !attempt.thread) attempts.delete(key)
      }
    })
  }
}
