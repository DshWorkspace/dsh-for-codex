import { setTimeout as delay } from 'node:timers/promises'
import { CodexRpcError, iterateCodexPages, readCodexPages } from './app-server.mjs'
import { catalogSourceKinds } from './catalog.mjs'
import { codexTaskToolsConfig } from './codex-task-tools-config.mjs'
import { readThreadTurns } from './live-history.mjs'

/** 原生 UUID 的不同写法指向同一个会话，非 UUID 标识保持原样。 */
export function canonicalThreadId(id) {
  const uuid = id.replace(/^(?:urn:uuid:|\{)|\}$/g, '')
  return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(uuid)
    ? uuid.replaceAll('-', '').toLowerCase() : id
}

/** 从原生队列读取当前顺序。读取待发记录无需加载线程。 */
export function readConversationQueue(request, threadId) {
  return readCodexPages(cursor => request('thread/queue/list', {
    threadId, limit: 100, ...(cursor != null && { cursor }),
  }))
}

/** 回执可能已从待发队列进入历史。按原生客户端消息标识查找同一次提交。 */
export async function findThreadSubmission(request, threadId, clientUserMessageId) {
  const queuedSubmission = (await readConversationQueue(request, threadId))
    .find(item => item.clientUserMessageId === clientUserMessageId)
  if (queuedSubmission) return { queuedSubmission }
  for await (const page of iterateCodexPages(cursor => readThreadTurns(request, {
    threadId, limit: 25, cursor, sortDirection: 'desc', itemsView: 'full',
  }))) {
    const turn = page.data.find(candidate => candidate.items?.some(item => item.type === 'userMessage' && item.clientId === clientUserMessageId))
    if (turn) return { turn }
  }
}

/** 从原生状态检查网页能否提交输入。浏览路径直接使用 thread/read。 */
export async function addressableThread(request, threadId, allowArchived = false) {
  const { thread } = await request('thread/read', { threadId })
  if ((!allowArchived && thread.archived) || thread.ephemeral || thread.canAcceptDirectInput === false) {
    throw new CodexRpcError({ code: -32600, message: '此会话无法从网页直接操作。', data: { reason: 'thread-unavailable' } })
  }
  return thread
}

export async function isArchived(request, threadId) {
  // 即使精确指定 ID，原生列表的默认来源也会排除已归档的 exec 会话。
  const { data } = await request('thread/list', {
    archived: true, includedThreadIds: [threadId], modelProviders: [], limit: 1, sourceKinds: catalogSourceKinds,
  })
  const key = canonicalThreadId(threadId)
  return data.some(thread => canonicalThreadId(thread.id) === key)
}

/** 用户提交时才取消归档。thread/read 的 notLoaded 同样适用于未归档的冷会话。 */
export async function unarchiveForSubmission(request, thread) {
  try {
    if (!await isArchived(request, thread.id)) return addressableThread(request, thread.id)
    try {
      return (await request('thread/unarchive', { threadId: thread.id })).thread
    } catch (error) {
      // 另一客户端可能已恢复同一线程。以最新归档目录为准再接着提交。
      if (!(error instanceof CodexRpcError) || await isArchived(request, thread.id)) throw error
      return addressableThread(request, thread.id)
    }
  } catch (error) {
    if (!(error instanceof CodexRpcError)) throw error
    throw new CodexRpcError({ code: error.code, message: `无法取消归档。${error.message}`, data: { reason: 'unarchive-failed' } })
  }
}

/** 仅恢复仍未加载的会话，复查期间由 CLI 加载的会话直接复用现有运行时。 */
export async function resumeThread(request, thread, profileDirectory, onResume, settings) {
  if (thread.status?.type !== 'notLoaded') return thread
  const current = await addressableThread(request, thread.id)
  if (current.status?.type !== 'notLoaded') return current
  // 线程卸载后不会保留 MCP 配置，热附加也无法补装。冷恢复可能立即启动待发项。
  const config = { ...settings?.config, ...codexTaskToolsConfig(request.socketPath, profileDirectory) }
  const resumed = await request('thread/resume', { ...settings, config, threadId: thread.id, excludeTurns: true }).catch(error => {
    if (!(error instanceof CodexRpcError)) throw error
    throw new CodexRpcError({ code: error.code, data: error.data, message: `无法恢复会话。${error.message}` })
  })
  onResume?.(thread.id, resumed)
  return resumed.thread
}

/** 原生可能在确认入队与历史落盘之间暂时查不到回执。 */
export async function waitForSubmissionReceipt(signal, read) {
  const deadline = performance.now() + 750
  do {
    const result = await read()
    if (result) return result
    await delay(50, undefined, { signal })
  } while (performance.now() < deadline)
}

/** 原生接纳提交时可能还未发布活动状态。确认这段空闲期之前不要释放刚建立的订阅。 */
export async function waitForThreadActivity(request, threadId, signal) {
  const deadline = performance.now() + 1_000
  try {
    do {
      const { thread } = await request('thread/read', { threadId })
      if (thread.status?.type !== 'idle') return
      await delay(50, undefined, { signal })
    } while (performance.now() < deadline)
  } catch {
    // 读取或连接失败时仍保留已经收到的原生提交确认。
  }
}

/** 同一 Host 按线程串行提交，避免恢复、修改历史和发送互相穿插。 */
export function createThreadSubmissionQueue() {
  const pending = new Map()
  return async (threadId, run) => {
    // 只规范化互斥键。原生 RPC 和本地草稿仍使用提交者提供的原标识。
    const key = canonicalThreadId(threadId)
    const previous = pending.get(key)
    const current = previous ? previous.then(run, run) : run()
    pending.set(key, current)
    try {
      return await current
    } finally {
      if (pending.get(key) === current) pending.delete(key)
    }
  }
}
