import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CodexRpcError, withCodexReader } from './app-server.mjs'
import { checkIdleTarget } from './conversation-actions.mjs'
import { createDefaultPreference } from './default-preference.mjs'
import { explicitlyRejected } from './first-submission.mjs'
import { readLatestTurn, readThreadTurns } from './live-history.mjs'
import { addressableThread, canonicalThreadId, findThreadSubmission, waitForSubmissionReceipt } from './thread-runtime.mjs'
import { userInputText } from '../shared/user-input.js'
import { fileAttachmentOf } from '../shared/file-attachments.js'

function conflict(message) {
  throw new CodexRpcError({ code: -32600, message })
}

function view(record) {
  if (!record) return null
  const { clientUserMessageId, phase, error, input } = record
  return { clientUserMessageId, phase, error, text: userInputText(input),
    files: input.map(fileAttachmentOf).filter(Boolean).map(file => file.name),
    images: input.filter(part => part.type === 'image').length }
}

function userMessages(turn) {
  return (turn.items ?? []).filter(item => item.type === 'userMessage').map(item => item.id)
}

function successful(turn) {
  return turn.status === 'completed' && !turn.error
}

function completedCompact(turn) {
  return successful(turn) && turn.items?.length && turn.items.every(item => item.type === 'contextCompaction')
}

/**
 * Host 保管尚未交给 Codex 的消息。原生队列在压缩失败后仍可消费，只有独立的压缩轮次
 * 确认成功才能入队。每次推进只占用一次线程提交顺序，等待期间允许用户接管和取消。
 */
export function createCompactFollowups(socketPath, signal = new AbortController().signal, submit, directory, steers,
  startCompact, sendPrompt, available = () => true) {
  const storage = createDefaultPreference(directory && join(directory, 'compact-followups.json'), 'pending')
  const pending = new Map()
  const observers = new Set()
  const timers = new Map()
  const get = threadId => pending.get(canonicalThreadId(threadId))
  const ready = storage.get().then(records => {
    for (const record of records ?? []) {
      pending.set(canonicalThreadId(record.threadId), record)
      schedule(record)
    }
  })
  // 文件不可读时保留原件，后续登记也必须等待读取成功。
  ready.catch(() => {})
  signal.addEventListener('abort', () => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }, { once: true })

  function watch(threadId, send, lifetime) {
    const key = canonicalThreadId(threadId)
    const publish = record => send({ type: 'compact-followup', followup: view(record) })
    void ready.then(() => {
      if (lifetime.aborted) return
      const observer = { key, publish }
      observers.add(observer)
      lifetime.addEventListener('abort', () => observers.delete(observer), { once: true })
      if (pending.has(key)) publish(pending.get(key))
    }).catch(() => {})
  }

  async function save(threadId, record) {
    const key = canonicalThreadId(threadId)
    await storage.update(records => {
      const rest = (records ?? []).filter(item => canonicalThreadId(item.threadId) !== key)
      if (record) rest.push(record)
      return rest
    })
    clearTimeout(timers.get(key))
    timers.delete(key)
    if (record) pending.set(key, record)
    else pending.delete(key)
    for (const observer of observers) if (observer.key === key) observer.publish(record)
    return record
  }

  function schedule(record, delay = 0) {
    if (!record || signal.aborted || ['failed', 'uncertain'].includes(record.phase)) return
    const { threadId } = record
    const key = canonicalThreadId(threadId)
    const timer = setTimeout(() => {
      timers.delete(key)
      void submit(threadId, async () => {
        if (signal.aborted || get(threadId) !== record) return
        try {
          if (!available()) conflict('Codex 来源已停用。')
          await advance(record)
        } catch (error) {
          if (signal.aborted) return
          const current = get(threadId)
          if (!current) return
          if (current.phase === 'sending') {
            await reconcile(current)
          } else {
            await save(threadId, { ...current, phase: 'failed', error: error.message })
          }
        }
        const next = get(threadId)
        schedule(next, next === record ? 1000 : 0)
      }).catch(error => {
        // 原子写入失败时，磁盘上仍保留最后一个检查点，不能越过检查点再次写原生队列。
        if (!signal.aborted) console.error('保存 Compact 后续消息失败', error)
      })
    }, delay)
    timers.set(key, timer.unref())
  }

  // 原生队列不按客户端消息 ID 去重。发送中断或 Host 重启时只核对队列和历史。
  async function reconcile(record) {
    const { threadId, clientUserMessageId } = record
    const receipt = await withCodexReader(socketPath, signal, rpc =>
      findThreadSubmission(rpc, threadId, clientUserMessageId)).catch(() => undefined)
    return save(threadId, receipt ? undefined : { ...record, phase: 'uncertain',
      error: '尚未确认发送结果，请核对原生队列和会话历史。' })
  }

  async function deliver(record, compactId) {
    const { threadId, clientUserMessageId, input } = record
    const sending = { ...record, compactId, phase: 'sending' }
    await save(threadId, sending)
    let attempted = false
    try {
      const result = await sendPrompt(threadId, { clientUserMessageId, mode: 'queue', expectedIdleTurnId: compactId },
        input, signal, async (rpc, method, params) => {
          signal.throwIfAborted()
          attempted = true
          return rpc(method, params)
        })
      if (result.queuedSubmission?.id || result.turn?.id) return save(threadId)
    } catch (error) {
      if (!attempted || explicitlyRejected(error)) {
        return save(threadId, { ...sending, phase: 'failed', error: error.message })
      }
    }
    return reconcile(sending)
  }

  async function advance(record) {
    const { threadId, phase, before, compactId } = record
    if (phase === 'sending') return reconcile(record)
    if (phase === 'starting') conflict('未收到压缩启动回执，请先检查会话。')
    const completed = await withCodexReader(socketPath, signal, async rpc => {
      const thread = await addressableThread(rpc, threadId)
      if (phase === 'waiting') {
        if (thread.status?.type === 'active') {
          if ((await readLatestTurn(rpc, threadId, 'notLoaded'))?.id !== before) conflict('会话已开始其他轮次。')
          return
        }
        await checkIdleTarget(rpc, threadId, before, steers, thread, record.retryFailed)
        if (record.messages) {
          const turn = await readLatestTurn(rpc, threadId, 'full')
          if (turn?.id !== before || !successful(turn)) conflict('原轮次未正常结束。')
          if (!isDeepStrictEqual(userMessages(turn), record.messages)) conflict('原轮次中有新的用户输入。')
        }
        await startCompact(rpc, record, signal, async (method, params) => {
          await save(threadId, { ...record, phase: 'starting' })
          await checkIdleTarget(rpc, threadId, before, steers, undefined, record.retryFailed)
          signal.throwIfAborted()
          const result = await rpc(method, params)
          await save(threadId, { ...record, phase: 'compacting' })
          return result
        })
        return
      }

      // compact/start 只返回 {}。最新轮次必须紧邻原末轮，且不能混有自动压缩或用户输入。
      const recent = async () => {
        const { data } = await readThreadTurns(rpc, { threadId, limit: 2, sortDirection: 'desc', itemsView: 'notLoaded' })
        return data[0]?.id === before ? undefined : data
      }
      const [last, previous] = await waitForSubmissionReceipt(signal, recent) ?? []
      if (!last?.id || previous?.id !== before || (compactId && compactId !== last.id)) conflict('无法确认本次压缩轮次，会话可能已变化。')
      if (last.status === 'inProgress' || thread.status?.type === 'active') {
        if (!compactId) await save(threadId, { ...record, compactId: last.id })
        return
      }
      if (!successful(last)) conflict(last.error?.message || '压缩失败或已被中断。')
      const turn = await readLatestTurn(rpc, threadId, 'full')
      if (turn?.id !== last.id || !completedCompact(turn)) conflict('未确认独立的压缩结果。')
      return turn.id
    })
    if (completed) await deliver(record, completed)
  }

  async function requireEmpty(threadId) {
    await ready
    if (get(threadId)) conflict('已有压缩后待发送的消息，请先处理。')
  }

  async function handle(threadId, fields, input, requestSignal, readThread) {
    await ready
    const { action, clientUserMessageId, expectedTurnId, expectedIdleTurnId, modelDraft, permissionDraft } = fields
    const current = get(threadId)
    const response = record => ({ followup: view(record) })
    if (action === 'compact-status') return response(current)
    if (action === 'compact') {
      if (current?.clientUserMessageId === clientUserMessageId && isDeepStrictEqual(input, current.input)) return response(current)
      await requireEmpty(threadId)
    } else {
      if (current?.clientUserMessageId !== clientUserMessageId) conflict('待发送消息已变化。')
      if (action === 'compact-cancel') return response(await save(threadId))
      if (current.phase === 'uncertain') return response(await reconcile(current))
      if (current.phase !== 'failed') conflict('仍在等待压缩或发送结果。')
    }

    const record = await withCodexReader(socketPath, requestSignal, async rpc => {
      const thread = await readThread(rpc)
      const itemsView = thread.status?.type === 'active' || current?.compactId ? 'full' : 'notLoaded'
      const [last, queue] = await Promise.all([readLatestTurn(rpc, threadId, itemsView), steers.read(rpc, threadId)])
      if (!last?.id) conflict('此会话还没有可压缩的历史。')
      if (queue.data.length || queue.steers.length) conflict('请先处理当前会话的待发队列。')
      const running = last.status === 'inProgress'
      const retryFailed = last.status === 'failed' && thread.status?.type === 'systemError'
      if (!retryFailed && (running ? thread.status?.type !== 'active' : !['idle', 'notLoaded'].includes(thread.status?.type))) {
        conflict('会话状态正在变化，请稍后重试。')
      }
      if ((expectedTurnId !== undefined && (last.id !== expectedTurnId || (!running && !successful(last))))
        || (expectedIdleTurnId !== undefined && (running || last.id !== expectedIdleTurnId))) conflict('会话已变化，请重新提交。')
      // 入队明确被拒绝时，若已确认的压缩仍是末轮，只重试发送。
      if (current?.compactId === last.id && completedCompact(last)) {
        return { ...current, phase: 'compacting', error: undefined }
      }
      return { threadId, clientUserMessageId, input: input ?? current.input, phase: 'waiting', before: last.id, retryFailed,
        messages: running ? userMessages(last) : undefined, settings: current?.settings ?? { modelDraft, permissionDraft } }
    })
    await save(threadId, record)
    schedule(record)
    return response(record)
  }

  return { handle, requireEmpty, watch }
}
