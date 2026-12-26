import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'
import { pinnedSectionId } from '../shared/thread-sections.js'
import { CodexRpcError, withCodexReader } from './app-server.mjs'
import { submissionModel, updateModelSelection, validateModelDraft } from './models.mjs'
import { threadModelOptions } from './model-preferences.mjs'
import { submissionRuntime, validateSubmissionSettings } from './conversation-actions.mjs'
import { resolveWorkspacePaths } from './workspace-paths.mjs'
import { readEditableInput, sendAfterRevert } from './thread-edit.mjs'
import { readThreads } from './catalog.mjs'
import { canonicalThreadId, createThreadSubmissionQueue, resumeThread, unarchiveForSubmission } from './thread-runtime.mjs'
import { readLatestTurn } from './live-history.mjs'
import { replaceUserInputText, userInputText } from '../shared/user-input.js'
import { resolveInputSkills } from './skills.mjs'
import { codexTaskToolsConfig, requireThreadReadTool } from './codex-task-tools-config.mjs'
import { hasThreadReferences, prepareThreadReferences } from '../shared/thread-references.js'

function historyUnavailable(thread, allowArchived = false) {
  if (thread.status?.type === 'active') return '会话仍在运行。请停止当前轮次，或等待它结束。'
  if (thread.historyMode !== 'paginated' || (!allowArchived && thread.archived) || thread.ephemeral || thread.canAcceptDirectInput === false
    || !['idle', 'notLoaded'].includes(thread.status?.type)) {
    return '修改历史需要一个支持分页历史且可直接操作的空闲会话。'
  }
}

/** 只开放会话管理动作。浏览器不能指定要转发的 RPC 或改变原生线程控制权。 */
export function createThreadActionRoute(socketPath, ownerSignal, submit = createThreadSubmissionQueue(), backgroundTerminals, permissions, titles, models) {
  const historyActions = new Set()
  return {
    path: '/api/codex/thread-action',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!isJsonRequest(request)) return json({ error: '只接受 JSON 请求。' }, 415)
      const input = await readJsonBody(request)
      const { threadId, action, expectedRevision, name, pinned, provider, model, reasoningEffort, serviceTier,
        stopActivity, lastTurnId, beforeTurnId, itemId, text, headTurnId, clientUserMessageId,
        modelDraft, permissionDraft, processId } = input ?? {}
      if (typeof threadId !== 'string' || !threadId.trim()) return json({ error: '缺少 Codex 线程 ID。' }, 400)
      const signal = requestSignal(request, ownerSignal)
      const lifecycle = action === 'archive' || action === 'unarchive' || action === 'delete'
      let method
      let params
      if (action === 'read' || action === 'unread') {
        if (typeof expectedRevision !== 'string' || !expectedRevision) return json({ error: '缺少阅读回执版本。' }, 400)
        method = 'thread/readState/update'
        params = { threadId, operation: { type: action }, expectedRevision }
      } else if (action === 'terminate-background-terminal' && backgroundTerminals) {
        if (typeof processId !== 'string' || !processId.trim()) return json({ error: '缺少 Codex 后台进程 ID。' }, 400)
      } else if (action === 'rename' && typeof name === 'string' && name.trim()) {
        method = 'thread/name/set'
        params = { threadId, name }
      } else if (action === 'pin' && typeof pinned === 'boolean') {
        method = 'thread/section/move'
        params = { threadId, sectionId: pinned ? pinnedSectionId : null }
      } else if (lifecycle) {
        method = `thread/${action}`
        params = { threadId }
      } else if (action === 'fork' && (lastTurnId === undefined || (typeof lastTurnId === 'string' && lastTurnId.trim()))) {
        method = 'thread/fork'
        params = { threadId, excludeTurns: true, deferGoalContinuation: true, ...(lastTurnId && { lastTurnId }) }
      } else if ((action === 'revert' || (action === 'edit' && typeof itemId === 'string' && itemId.trim()
        && typeof text === 'string')) && typeof headTurnId === 'string' && headTurnId.trim()
        && typeof beforeTurnId === 'string' && beforeTurnId.trim()) {
        // 旧页面可能不带提交 ID。新页面的 ID 必须在回退前通过原生参数校验。
        if (action === 'edit' && clientUserMessageId !== undefined
          && (typeof clientUserMessageId !== 'string' || !clientUserMessageId.trim())) return json({ error: '无效的消息 ID。' }, 400)
        method = 'thread/revert'
        params = { threadId, beforeTurnId }
      } else if (action !== 'model') {
        return json({ error: '无效的会话管理操作。' }, 400)
      }

      const modifiesHistory = action === 'edit' || action === 'revert'
      const historyKey = modifiesHistory && canonicalThreadId(threadId)
      if (modifiesHistory) {
        if (historyActions.has(historyKey)) return json({ error: '此会话正在修改历史。' }, 409)
        historyActions.add(historyKey)
      }
      try {
        if (action === 'terminate-background-terminal') {
          return json(await backgroundTerminals.terminate(threadId, processId, signal))
        }
        if (action === 'model') {
          return json(await submit(threadId, () => withCodexReader(socketPath, signal, async request => {
            const chosen = { provider, model, reasoningEffort, serviceTier }
            validateModelDraft(undefined, chosen)
            const thread = serviceTier !== undefined ? (await request('thread/read', { threadId })).thread : undefined
            if (thread) await submissionModel(request, undefined, chosen, thread)
            const result = await updateModelSelection(request, { threadId, ...chosen },
              serviceTier !== undefined ? signal : undefined, thread, permissions?.readDraftSettings)
            // 菜单一次只手选一项。随模型切换清除不兼容的档位时，继续跟随默认速度。
            await models?.remember(threadId, result.selection, model ? { model } : chosen)
            const modelDefault = result.selection && await models?.get({ id: threadId, modelProvider: result.selection.provider })
            return modelDefault ? { ...result, modelDefault } : result
          })))
        }
        if (modifiesHistory || (action === 'archive' && stopActivity !== true)) {
          const run = () => withCodexReader(socketPath, signal, async request => {
            const { thread: initial } = await request('thread/read', { threadId })
            if (action === 'archive') {
              const activity = await archiveActivity(request, initial)
              if (activity.length) return json({ reason: 'archiveActive', activity, error: '会话仍有运行中的操作。' }, 409)
              return json(await request(method, params))
            }

            const unarchive = input.unarchive === true
            const unavailable = historyUnavailable(initial, unarchive)
            if (unavailable) return json({ error: unavailable }, 409)
            const stale = async () => (await readLatestTurn(request, threadId, 'notLoaded'))?.id !== headTurnId
            const historyChanged = () => json({ error: '会话历史已有变化。请核对记录后重新发起操作。' }, 409)
            if (await stale()) return historyChanged()
            const original = action === 'edit' && await readEditableInput(request, threadId, beforeTurnId, itemId)
            const replacement = original && replaceUserInputText(original, text)
            if (replacement && !replacement.length) return json({ error: '请输入消息内容。' }, 400)
            const draft = { modelDraft, permissionDraft }
            if (replacement) await validateSubmissionSettings(request, initial, draft, permissions)
            if (unarchive && !replacement && beforeTurnId !== headTurnId) {
              // 只在归档状态可能改变之前确认所选回复轮次仍存在。
              const { data } = await request('thread/items/list', { threadId, turnId: beforeTurnId, limit: 1 })
              if (!data.length) return historyChanged()
            }

            const thread = unarchive ? await unarchiveForSubmission(request, initial) : initial
            if (unarchive) {
              const unavailable = historyUnavailable(thread)
              if (unavailable) return json({ error: unavailable }, 409)
              if (await stale()) return historyChanged()
            }
            const cold = thread.status.type === 'notLoaded'
            const hasQueued = async () => (await request('thread/queue/list', { threadId, limit: 1 })).data.length > 0
            const queued = () => json({ error: '请先处理待发消息，再修改对话记录。' }, 409)
            // 冷恢复可能自行领取待发项。已取消归档的线程也可能被别的客户端先恢复。
            if ((cold || unarchive || replacement) && await hasQueued()) return queued()
            let runtime = thread
            let permission
            const references = replacement && hasThreadReferences(replacement, threadId)
            if (replacement) ({ runtime, permission } = await submissionRuntime(request, thread, draft, signal, permissions, models))
            else if (cold) runtime = await resumeThread(request, thread, models?.directory)
            if (references) await requireThreadReadTool(request, threadId)
            // 恢复可能改变工作目录。在实际目录解析技能，成功后再回退历史。
            const revised = replacement && prepareThreadReferences(
              await resolveInputSkills(request, replacement, () => runtime.cwd ?? thread.cwd, userInputText(original)), threadId)
            if (revised && !revised.length) return json({ error: '请输入消息内容。' }, 400)
            // 线程队列只能串行化本 Host 的操作。等所有准备完成，紧邻回退核对其他客户端的写入。
            if (await hasQueued()) return queued()
            const { thread: current } = await request('thread/read', { threadId })
            const blocked = historyUnavailable(current)
            if (blocked || current.status?.type !== 'idle' || current.cwd !== runtime.cwd) {
              return json({ error: blocked ?? '会话状态已变化，请重试。' }, 409)
            }
            if (await stale()) return historyChanged()
            if (!revised) {
              const result = await request(method, params)
              if (titles) result.thread = await titles.restoreTitle(request, result.thread)
              return json(result)
            }
            try {
              await request(method, params)
            } catch (error) {
              // 原生保存后还要重建运行时。如果这一步断线或失败，不能假定旧历史仍存在。
              if (error instanceof CodexRpcError && [-32602, -32601, -32600].includes(error.code)) throw error
              return json({ error: '无法确认回退是否完成。请先核对当前会话。' }, 409)
            }
            const sent = await sendAfterRevert(request, threadId, revised, signal, clientUserMessageId)
            if (sent.error) return json({ error: sent.error }, 409)
            if (sent.turn?.id) titles?.schedule(runtime, undefined, sent.turn.id)
            return json(permission ? { ...sent, permission } : sent)
          })
          return await submit(threadId, run)
        }
        const restoreArchived = (action === 'fork' || action === 'rename') && input.unarchive === true
        const forkAtTurn = action === 'fork' && Boolean(lastTurnId)
        const run = () => withCodexReader(socketPath, signal, async request => {
          let unarchived
          if (restoreArchived) {
            const { thread } = await request('thread/read', { threadId })
            unarchived = await unarchiveForSubmission(request, thread)
          }
          // 分叉和改名只需要原生记录，源线程可以保持未加载。
          if (action === 'fork') {
            const config = codexTaskToolsConfig(request.socketPath, models?.directory)
            const preference = await models?.get()
            const source = preference?.serviceTier && !preference.model ? (await request('thread/read', { threadId })).thread : undefined
            const selection = await submissionModel(request, preference, undefined, source)
            const result = await request(method, { ...params, ...threadModelOptions(selection, config) })
            if (forkAtTurn && titles) result.thread = await titles.restoreTitle(request, result.thread, threadId)
            return result
          }
          if (action === 'rename' && titles) return titles.manualRename(request, params, unarchived)
          return request(method, params)
        })
        const result = await (lifecycle || action === 'rename' || restoreArchived || forkAtTurn ? submit(threadId, run) : run())
        if (action === 'fork' || action === 'unarchive') {
          return json({ ...result, workspacePaths: await resolveWorkspacePaths([result.thread.cwd]) })
        }
        return json(result)
      } catch (error) {
        if (error instanceof CodexRpcError) {
          if (error.data?.reason === 'readStateConflict') {
            return json({ error: '阅读状态已更新。', readState: error.data.readState }, 409)
          }
          if (error.data?.reason === 'modelSelectionUnavailable') return json({ error: error.message }, 409)
          return json({ error: error.message }, error.code === -32600 || error.code === -32602 ? 400 : 502)
        }
        return json({ error: '无法连接 Codex App Server。' }, 503)
      } finally {
        if (modifiesHistory) historyActions.delete(historyKey)
      }
    },
  }
}

async function archiveActivity(request, thread) {
  if (thread.status?.type === 'active') return [{ kind: 'turn' }]
  // Codex 归档会结束子代理，即使该代理已归档，原生协作运行时也可能仍在运行。
  const pages = await Promise.all([false, true].map(archived => readThreads(request, {
    ancestorThreadId: thread.id, sourceKinds: ['subAgent'], archived, useStateDbOnly: true,
  })))
  const items = pages.flat().filter(child => child.status?.type === 'active')
    .map(child => ({ id: child.id, label: child.agentNickname || child.agentRole || child.name }))
  return items.length ? [{ kind: 'subagent', items }] : []
}
