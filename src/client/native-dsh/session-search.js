// 两代侧栏分别传入搜索词和带归档范围的请求。新版直接迭代返回值，不能再包一层 Promise。
export function searchSidebar(sessions, query, signal, options) {
  if (typeof query !== 'string') return sessions.searchStream(query, signal, options?.sourceIds)
  return sessions.search(query, signal, options).then(result => {
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  })
}

const archiveFilters = { exclude: 'default', include: 'show', only: 'only' }

/** Codex 和 ACP 沿用各自的正文搜索、目录补齐与分页。外部摘要不带角色，仅作普通正文展示。 */
export async function* streamSessionSearch({ query, archived = 'exclude', seen }, signal) {
  signal?.throwIfAborted()
  const result = await this.search(query, signal, archiveFilters[archived], seen)
  signal?.throwIfAborted()
  if (!result.ok) throw new Error(result.error.message)
  const previous = new Set(seen)
  const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
  const items = result.value.items.filter(item => !previous.has(item.sessionId)).map(item => {
    const snippet = item.snippet ?? ''
    const highlights = Array.from(snippet.matchAll(pattern), match => ({ start: match.index, end: match.index + match[0].length }))
    return { ...item, snippet, field: 'response', highlights }
  })
  if (items.length) yield { type: 'matches', items }
  yield { type: 'done', available: true, complete: true, hasMore: items.length > 0 && result.value.hasMore }
}

/** 旧调用者仍取一次性结果。仅在原生控制器已移除 search 时消费新版流。 */
export async function searchSource(source, query, signal, filter) {
  const { sessions } = source
  if (sessions.search) {
    return (source.id === 'codex' || source.kind === 'acp') && filter !== undefined
      ? sessions.search(query, signal, filter) : sessions.search(query, signal)
  }
  const archived = filter === 'only' ? 'only' : filter === 'default' ? 'exclude' : 'include'
  const items = []
  for await (const frame of sessions.searchStream({ query, archived }, signal)) {
    if (frame.type === 'matches') items.push(...frame.items)
    else return { ok: true, value: { items, hasMore: frame.hasMore } }
  }
  throw new Error('DSH 搜索流提前结束。')
}

/** 独立交付各来源的批次。只向所属来源送回已见 ID，索引进度和分页标记在最后合并一次。 */
export async function* streamHarnessSearch(sources, identity, request, signal) {
  signal?.throwIfAborted()
  const pending = new Map()
  const done = []
  let failure
  function advance(source, iterator) {
    pending.set(source, iterator.next().then(result => ({ source, iterator, ...result }), error => ({ source, error })))
  }
  async function* frames(source) {
    const seen = request.seen?.map(identity).filter(row => row.sourceId === source.id).map(row => row.nativeId)
    const local = seen ? { ...request, seen } : request
    const stream = source.sessions.searchStream ?? streamSessionSearch
    yield* stream.call(source.sessions, local, signal)
  }
  for (const source of sources) advance(source, frames(source))
  try {
    while (pending.size) {
      const { source, iterator, value, error } = await Promise.race(pending.values())
      pending.delete(source)
      signal?.throwIfAborted()
      if (!value) {
        failure ??= error ?? new Error('搜索流提前结束。')
        continue
      }
      if (value.type === 'done') {
        done.push(value)
        await iterator.return()
        continue
      }
      advance(source, iterator)
      yield { type: 'matches', items: value.items.map(item => ({ ...item, sessionId: source.sessionId(item.sessionId) })) }
    }
  } finally {
    for (const step of pending.values()) void step.then(({ iterator }) => iterator?.return()).catch(() => {})
  }
  if (failure && !done.length) throw failure
  const progress = done.find(frame => frame.progress?.state === 'indexing')?.progress ?? done.find(frame => frame.progress)?.progress
  yield { type: 'done', hasMore: done.some(frame => frame.hasMore), available: !sources.length || done.some(frame => frame.available),
    complete: done.every(frame => frame.complete), ...(progress && { progress }) }
}
