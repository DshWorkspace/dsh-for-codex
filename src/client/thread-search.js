import { readPage } from './api.js'
import { iterateCodexPages } from '../shared/pages.js'

export const searchResultLimit = 20

/** Codex 为普通和归档历史提供独立分页，两种来源共用侧栏的结果上限。 */
export async function searchCodexThreads(searchTerm, signal, filter = 'default', includeExec = false, seen) {
  const scopes = filter === 'show' ? [false, true] : [filter === 'only']
  const previous = new Set(seen)
  const pages = await Promise.all(scopes.map(async archived => {
    const params = { searchTerm, ...(archived && { archived: 1 }), ...(includeExec && { includeExec: 1 }) }
    const data = [], workspacePaths = {}
    let nextCursor
    // DSH 续页只传已见 ID，Codex 的普通和归档游标各自推进，不在不同查询间共享。
    for await (const page of iterateCodexPages(cursor => readPage('search', cursor ? { ...params, cursor } : params, signal))) {
      for (const item of page.data) {
        if (!previous.has(item.thread.id)) data.push(archived ? { ...item, thread: { ...item.thread, archived: true } } : item)
      }
      Object.assign(workspacePaths, page.workspacePaths)
      nextCursor = page.nextCursor
      if (!previous.size || data.length >= searchResultLimit) break
    }
    return { data, workspacePaths, nextCursor }
  }))
  const ranked = pages.flatMap(page => page.data)
  if (pages.length > 1) ranked.sort((a, b) => (b.thread.updatedAt ?? 0) - (a.thread.updatedAt ?? 0))
  const unique = new Map()
  for (const item of ranked) if (!unique.has(item.thread.id)) unique.set(item.thread.id, item)
  return {
    data: [...unique.values()].slice(0, searchResultLimit),
    workspacePaths: Object.assign({}, ...pages.map(page => page.workspacePaths)),
    hasMore: unique.size > searchResultLimit || pages.some(page => Boolean(page.nextCursor)),
  }
}
