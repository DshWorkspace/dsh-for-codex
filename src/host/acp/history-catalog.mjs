import { randomUUID } from 'node:crypto'
import { acpMessageText } from '../../shared/acp-messages.js'
import { turnMessages } from './history-read.mjs'
import { AcpHostError } from './errors.mjs'
import { grokRequest } from './extensions.mjs'
import { acpSessionInfo } from './session.mjs'
import { inputSnippet } from '../../shared/user-input.js'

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
  if (transport.catalog) return transport.catalog(cwd)
  const { sessionCapabilities, air, v2, opencode } = await transport.ready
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
      if (!sessions.has(row.sessionId)) {
        const info = catalogInfo(row)
        if (opencode && row.parentId) info.parentId = row.parentId
        sessions.set(row.sessionId, info)
      }
    }
    cursor = page.nextCursor
    if (cursors.has(cursor)) throw new AcpHostError('ACP Agent 返回了重复的会话分页游标。')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  signal.throwIfAborted()
  return [...sessions.values()]
}

function loadedMessages(log) {
  if (!log?.length) return []
  const messages = []
  for (const item of turnMessages(log)) {
    if (item.kind !== 'tool') messages.push({ role: item.kind, text: acpMessageText(item.blocks), reply: item.reply })
  }
  return messages
}

// 只缓存同一个进程中有原生版本的正文。限制字符总量，避免少数长对话占满 Host。
const searchCaches = new WeakMap()
const maxCharacters = 8 * 1024 * 1024
const searchBatch = 6

function cacheFor(transport) {
  let cache = searchCaches.get(transport)
  if (!cache) searchCaches.set(transport, cache = {
    entries: new Map(), size: 0, generation: 0, epoch: randomUUID(), revisions: new Map(),
  })
  return cache
}

// 原生通知可以先于目录刷新到达，时间戳也可能未变。正在读取的旧结果不能回填缓存。
export function invalidateHistorySearch(transport, id) {
  const cache = searchCaches.get(transport)
  if (!cache) return
  cache.generation++
  if (id == null) {
    cache.epoch = randomUUID()
    cache.revisions.clear()
    cache.entries.clear()
    cache.size = 0
  } else {
    cache.revisions.set(id, cache.generation)
    if (!cache.entries.has(id)) return
    cache.size -= cache.entries.get(id).size
    cache.entries.delete(id)
  }
}

async function savedMessages(transport, info, record, signal, readLog) {
  const cache = cacheFor(transport)
  const { generation } = cache
  const revision = record?.revision
  const key = info.sessionId
  const previous = cache.entries.get(key)
  const cacheable = info.updatedAt && !info.running && !record?.running
  // 普通搜索缓存的 AIR 文本快照可能没有角色。能读完整历史时不能以此排除用户命中。
  if (cacheable && previous && previous.updatedAt === info.updatedAt && previous.cwd === info.cwd && previous.revision === revision
    && (!readLog || previous.typed)) {
    cache.entries.delete(key)
    cache.entries.set(key, previous)
    return previous.messages
  }
  let messages
  if (transport.read) {
    messages = loadedMessages(await transport.read(info, signal))
  } else if (readLog) {
    messages = loadedMessages(await readLog(info))
  } else {
    // AIR 的批量元数据可同时请求多个 ID，正文快照却要求只传一个 ID 及其原始 cwd。
    const result = await transport.agent.request('_session/batch_get', {
      sessionIds: [info.sessionId],
      _meta: { jetbrains: { air: { include: 'transcriptTextSnapshot', cwd: info.cwd } } },
    }, { cancellationSignal: signal })
    const snapshot = airOf(result.sessions.find(row => row.sessionId === info.sessionId))?.transcriptTextSnapshot
    messages = snapshot?.messages?.flatMap(({ text, role }) => typeof text === 'string' ? [{ text, role }] : [])
  }
  signal.throwIfAborted()
  if (!messages) throw new AcpHostError('无法获取会话正文。', 503)
  const size = messages.reduce((sum, value) => sum + value.text.length, 0)
  if (cacheable && cache.generation === generation && size <= maxCharacters && cache.entries.get(key) === previous
    && revision === record?.revision) {
    cache.entries.delete(key)
    cache.entries.set(key, { messages, size, typed: Boolean(transport.read || readLog), updatedAt: info.updatedAt, cwd: info.cwd, revision })
    cache.size += size - (previous?.size ?? 0)
    while (cache.size > maxCharacters || cache.entries.size > 1024) {
      const [id, expired] = cache.entries.entries().next().value
      cache.entries.delete(id)
      cache.size -= expired.size
    }
  }
  return messages
}

/** 仅内部 IPC 使用。版本随原生连接、目录通知和已加载会话变化，不把时间戳当作跨连接版本。 */
export function inputRows(transport, caps, catalog, records, ids) {
  const cache = cacheFor(transport)
  const rows = []
  for (const id of ids ?? new Set([...catalog.keys(), ...records.keys()])) {
    const record = records.get(id)
    const info = catalog.get(id)
    if (info?.parentId || (!info && !record?.created && !record?.running)) continue
    const loaded = Boolean(record?.transport || record?.running || !info ||
      !(transport.read || caps.sessionRead || caps.grok || caps.antigravity || caps.air?.includes('sessionTranscriptText')))
    const source = info ?? record.info
    const version = JSON.stringify([cache.epoch, cache.revisions.get(id), source.cwd, source.updatedAt,
      loaded, loaded && record?.revision, Boolean(source.running || record?.running)])
    rows.push({ id, version, durable: !loaded && !info.running, loaded })
  }
  return rows
}

/** 已加载和只读历史沿用侧栏的角色解析。查询不会为只有 load 能力的 Agent 打开会话。 */
export async function readIndexedInputs(transport, caps, catalog, records, expected, signal, readLog, replies) {
  const current = id => inputRows(transport, caps, catalog, records, [id])[0]
  const results = await Promise.allSettled(expected.map(async ({ id, version }) => {
    const row = current(id)
    if (row?.version !== version) return
    const record = records.get(id)
    const snapshot = row.loaded ? record?.snapshot : undefined
    if (snapshot?.historyWasPartial) return
    const messages = row.loaded ? loadedMessages(snapshot?.log)
      : await savedMessages(transport, catalog.get(id), record, signal, readLog)
    if (current(id)?.version !== version) return
    const running = record?.running || catalog.get(id)?.running
    const texts = []
    for (const [i, { role, text, reply }] of messages.entries()) {
      if (role === 'user') texts.push(text)
      if (!replies || role !== 'assistant' || !text) continue
      // 进行中的尾部可能只有一部分。AIR 文本快照只有角色，连续助手消息取最后一条为答复。
      if (running && i === messages.length - 1 && reply !== 'commentary') continue
      texts.push({ reply: reply ?? (messages[i + 1]?.role === 'assistant' ? 'commentary' : 'final'), text })
    }
    return texts
  }))
  signal.throwIfAborted()
  return results.map(result => result.value)
}

/** 先查询原生全文索引，未被索引的在途轮次和仅有 list/load 的来源再搜索已加载记录。 */
export async function searchHistory(transport, catalog, records, request, signal, readLog) {
  const { grok, air } = await transport.ready
  const query = typeof request.query === 'string' && request.query.trim()
  if (!query) throw new AcpHostError('请输入搜索词。', 400)
  const term = query.toLowerCase()
  const inputs = request.userInputs === true
  const scope = inputs ? new Set(request.sessionIds) : undefined
  const items = new Map()
  const limit = 20
  let offset = 0
  const local = new Set(Array.isArray(request.archived) ? request.archived : [])
  const seen = new Set(!inputs && Array.isArray(request.seen) ? request.seen : [])
  const matchesFilter = row => request.filter === 'show'
    || (row.archived ?? local.has(row.sessionId)) === (request.filter === 'only')
  // 原生全文返回的摘要不标角色。输入查询使用只读历史中已合并的消息。
  if (grok && !inputs) {
    do {
      signal.throwIfAborted()
      const page = await grokRequest(transport, 'session/search', { query, includeContent: true, limit, offset }, signal)
      for (const hit of page.results) {
        if (seen.has(hit.sessionId)) continue
        const info = catalog.get(hit.sessionId) ?? catalogInfo({ ...hit, title: hit.summary })
        if (!matchesFilter(info)) continue
        items.set(hit.sessionId, { sessionId: hit.sessionId, snippet: hit.snippet || hit.summary, info })
      }
      if (page.nextOffset == null) { offset = undefined; break }
      if (page.nextOffset <= offset) throw new AcpHostError('Agent 返回了重复的搜索分页。')
      offset = page.nextOffset
    } while (items.size < limit && offset <= 1000)
  }
  // 输入搜索传来的 ID 只用于缩小范围。元数据始终来自 Host 目录和已知会话。
  const ids = scope ?? new Set([...catalog.keys(), ...records.keys()])
  const matchText = messages => messages.find(({ role, text }) =>
    (!inputs || role === 'user') && text.toLowerCase().includes(term))?.text
  const missing = []
  function add(info, match) {
    const { sessionId } = info
    items.set(sessionId, { sessionId, snippet: inputSnippet(match, term), info })
  }
  for (const sessionId of ids) {
    signal.throwIfAborted()
    if (items.size > limit) break
    const record = records.get(sessionId)
    if (!catalog.has(sessionId) && !record?.created && !record?.running) continue
    const info = record?.info ?? catalog.get(sessionId)
    if (info.parentId || seen.has(sessionId) || items.has(sessionId) || !matchesFilter(info)) continue
    const match = !inputs && info.title?.toLowerCase().includes(term) ? info.title
      : matchText(loadedMessages(record?.snapshot.log))
    if (match) add(info, match)
    else if ((transport.read && !record?.nativeSession) || readLog || air?.includes('sessionTranscriptText')) missing.push(info)
  }
  // AIR 每次只能读取一条会话。分批按目录顺序收集，已满足结果上限就不再启动下一批。
  let failure, completed = 0
  for (let i = 0; i < missing.length && items.size <= limit; i += searchBatch) {
    signal.throwIfAborted()
    const batch = missing.slice(i, i + searchBatch)
    const results = await Promise.allSettled(batch.map(info => savedMessages(transport, info, records.get(info.sessionId), signal, readLog)))
    signal.throwIfAborted()
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') { failure ??= result.reason; continue }
      completed++
      const match = matchText(result.value)
      if (match) add(batch[index], match)
    }
  }
  if (failure && !completed && !items.size) throw failure
  signal.throwIfAborted()
  if (inputs) return { items: [...items.values()].map(({ sessionId, snippet }) => ({ sessionId, snippet })), failed: Boolean(failure) }
  return { items: [...items.values()].slice(0, limit), hasMore: items.size > limit || Boolean(offset) }
}
