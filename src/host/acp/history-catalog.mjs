import { AcpHostError } from './transport.mjs'
import { grokRequest } from './extensions.mjs'
import { acpSessionInfo } from './session.mjs'

function airOf(row) {
  return row?._meta?.jetbrains?.air
}

/** 标准列表与 AIR 的变化通知采用同一字段白名单，始终保留 Agent 报告的实际目录。 */
export function catalogInfo(row) {
  const air = airOf(row)
  return acpSessionInfo({ ...row, ...(air && {
    archived: air.archived === true, model: air.model, worktree: air.agentWorktree === true,
    running: air.state === 'running' || air.state === 'requires_action',
  }) })
}

export async function listHistory(transport, cwd, signal) {
  const { sessionCapabilities, air, v2 } = await transport.ready
  if (!v2 && !sessionCapabilities?.list) return []
  const list = { limit: 200, archived: 'all', includeWorktrees: true }
  const options = air?.includes('sessionIndex') ? { _meta: { jetbrains: { air: { version: 1, list } } } } : {}
  const sessions = new Map()
  const cursors = new Set()
  let cursor
  do {
    signal.throwIfAborted()
    const page = await transport.agent.request('session/list', {
      ...options, ...(cwd !== undefined && { cwd }), ...(cursor && { cursor }),
    }, { cancellationSignal: signal })
    for (const row of page.sessions) {
      if (!sessions.has(row.sessionId)) sessions.set(row.sessionId, catalogInfo(row))
    }
    cursor = page.nextCursor
    if (cursors.has(cursor)) throw new AcpHostError('ACP Agent 返回了重复的会话分页游标。')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  signal.throwIfAborted()
  return [...sessions.values()]
}

function loadedMessages(record) {
  const messages = []
  let kind
  for (const { content, update } of record?.snapshot.log ?? []) {
    if (content) {
      messages.push(content.map(part => part.text ?? '').join(''))
      kind = undefined
    }
    if (['user_message', 'agent_message'].includes(update?.sessionUpdate) && Array.isArray(update.content)) {
      messages.push(update.content.map(part => part.text ?? '').join(''))
      kind = undefined
      continue
    }
    if (update?.content?.type !== 'text' || !['user_message_chunk', 'agent_message_chunk'].includes(update.sessionUpdate)) continue
    if (kind === update.sessionUpdate) messages[messages.length - 1] += update.content.text
    else messages.push(update.content.text)
    kind = update.sessionUpdate
  }
  return messages
}

// 只缓存同一个进程中有原生版本的正文。限制字符总量，避免少数长对话占满 Host。
const searchCaches = new WeakMap()
const maxCharacters = 8 * 1024 * 1024
const searchBatch = 6

// 原生通知可以先于目录刷新到达，时间戳也可能未变。正在读取的旧结果不能回填缓存。
export function invalidateHistorySearch(transport, id) {
  const cache = searchCaches.get(transport)
  if (!cache) return
  cache.generation++
  if (id == null) {
    cache.entries.clear()
    cache.size = 0
  } else if (cache.entries.has(id)) {
    cache.size -= cache.entries.get(id).size
    cache.entries.delete(id)
  }
}

async function savedMessages(transport, info, record, signal) {
  let cache = searchCaches.get(transport)
  if (!cache) searchCaches.set(transport, cache = { entries: new Map(), size: 0, generation: 0 })
  const { generation } = cache
  const revision = record?.revision
  const key = info.sessionId
  const previous = cache.entries.get(key)
  const cacheable = info.updatedAt && !info.running && !record?.running
  if (cacheable && previous && previous.updatedAt === info.updatedAt && previous.cwd === info.cwd && previous.revision === revision) {
    cache.entries.delete(key)
    cache.entries.set(key, previous)
    return previous.messages
  }
  let messages
  if (transport.read) {
    messages = loadedMessages({ snapshot: { log: await transport.read(info, signal) } })
  } else {
    // AIR 的批量元数据可同时请求多个 ID，正文快照却要求只传一个 ID 及其原始 cwd。
    const result = await transport.agent.request('_session/batch_get', {
      sessionIds: [info.sessionId],
      _meta: { jetbrains: { air: { include: 'transcriptTextSnapshot', cwd: info.cwd } } },
    }, { cancellationSignal: signal })
    const snapshot = airOf(result.sessions.find(row => row.sessionId === info.sessionId))?.transcriptTextSnapshot
    messages = snapshot?.messages?.flatMap(({ text }) => typeof text === 'string' ? [text] : [])
  }
  signal.throwIfAborted()
  if (!messages) return []
  const size = messages.reduce((sum, value) => sum + value.length, 0)
  if (cacheable && cache.generation === generation && size <= maxCharacters && cache.entries.get(key) === previous
    && revision === record?.revision) {
    cache.entries.delete(key)
    cache.entries.set(key, { messages, size, updatedAt: info.updatedAt, cwd: info.cwd, revision })
    cache.size += size - (previous?.size ?? 0)
    while (cache.size > maxCharacters || cache.entries.size > 1024) {
      const [id, expired] = cache.entries.entries().next().value
      cache.entries.delete(id)
      cache.size -= expired.size
    }
  }
  return messages
}

/** 先查询原生全文索引，未被索引的在途轮次和仅有 list/load 的来源再搜索已加载记录。 */
export async function searchHistory(transport, catalog, records, request, signal) {
  const { grok, air } = await transport.ready
  const query = typeof request.query === 'string' && request.query.trim()
  if (!query) throw new AcpHostError('请输入搜索词。', 400)
  const term = query.toLowerCase()
  const items = new Map()
  const limit = 20
  let offset = 0
  const local = new Set(Array.isArray(request.archived) ? request.archived : [])
  const matchesFilter = row => request.filter === 'show'
    || (row.archived ?? local.has(row.sessionId)) === (request.filter === 'only')
  if (grok) {
    do {
      signal.throwIfAborted()
      const page = await grokRequest(transport, 'session/search', { query, includeContent: true, limit, offset }, signal)
      for (const hit of page.results) {
        const info = catalog.get(hit.sessionId) ?? catalogInfo({ ...hit, title: hit.summary })
        if (!matchesFilter(info)) continue
        items.set(hit.sessionId, { sessionId: hit.sessionId, snippet: hit.snippet || hit.summary, info })
      }
      if (page.nextOffset == null) { offset = undefined; break }
      if (page.nextOffset <= offset) throw new AcpHostError('Agent 返回了重复的搜索分页。')
      offset = page.nextOffset
    } while (items.size < limit && offset <= 1000)
  }
  const rows = new Map(catalog)
  for (const [id, record] of records) {
    if (rows.has(id) || record.created || record.running) rows.set(id, record.info)
  }
  const contains = text => text?.toLowerCase().includes(term)
  const missing = []
  function add(info, match) {
    const { sessionId } = info
    const start = Math.max(0, match.toLowerCase().indexOf(term) - 50)
    items.set(sessionId, { sessionId, snippet: match.slice(start, start + term.length + 110), info })
  }
  for (const [sessionId, info] of rows) {
    signal.throwIfAborted()
    if (items.size > limit) break
    if (items.has(sessionId) || !matchesFilter(info)) continue
    const match = contains(info.title) ? info.title : loadedMessages(records.get(sessionId)).find(contains)
    if (match) add(info, match)
    else if ((transport.read && !records.get(sessionId)?.nativeSession) || air?.includes('sessionTranscriptText')) missing.push(info)
  }
  // AIR 每次只能读取一条会话。分批按目录顺序收集，已满足结果上限就不再启动下一批。
  let failure, completed = 0
  for (let i = 0; i < missing.length && items.size <= limit; i += searchBatch) {
    signal.throwIfAborted()
    const batch = missing.slice(i, i + searchBatch)
    const results = await Promise.allSettled(batch.map(info => savedMessages(transport, info, records.get(info.sessionId), signal)))
    signal.throwIfAborted()
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') { failure ??= result.reason; continue }
      completed++
      const match = result.value.find(contains)
      if (match) add(batch[index], match)
    }
  }
  if (failure && !completed && !items.size) throw failure
  signal.throwIfAborted()
  return { items: [...items.values()].slice(0, limit), hasMore: items.size > limit || Boolean(offset) }
}
