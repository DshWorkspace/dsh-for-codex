import { iterateCodexPages } from './app-server.mjs'
import { readThreadTurns } from './live-history.mjs'
import { inputSnippet, inputTexts } from '../shared/user-input.js'

function matchItem(item, term) {
  for (const text of inputTexts(item)) {
    const hit = inputSnippet(text, term)
    if (hit) return hit
  }
}

/** 旧会话按完整轮次倒序查找，同一轮保持原生顺序。 */
async function* legacyItems(rpc, threadId) {
  const pages = iterateCodexPages(cursor => readThreadTurns(rpc, {
    threadId, cursor, itemsView: 'full', limit: 25, sortDirection: 'desc',
  }))
  for await (const { data } of pages) {
    for (const { items } of data) yield* items
  }
}

/** 非本机投影和活动会话只经所属 App Server 获取，轮首摘要会遗漏插话。 */
export async function readInputTexts(rpc, { id: threadId, historyMode }) {
  const texts = []
  if (historyMode === 'paginated') {
    const pages = iterateCodexPages(cursor => rpc('thread/items/list', {
      threadId, cursor, limit: 100, sortDirection: 'desc',
    }))
    for await (const { data } of pages) {
      for (const { item } of data) texts.push(...inputTexts(item))
    }
  } else {
    for await (const item of legacyItems(rpc, threadId)) texts.push(...inputTexts(item))
  }
  return texts
}

/** 会话搜索和命中位置均不带角色。按轮次合并条目读取，不能根据 ID 前缀或摘要推断角色。 */
async function matchThread(rpc, { id: threadId, historyMode }, searchTerm) {
  const term = searchTerm.toLowerCase()
  if (historyMode === 'legacy') {
    for await (const item of legacyItems(rpc, threadId)) {
      const hit = matchItem(item, term)
      if (hit) return hit
    }
    return
  }
  const pages = iterateCodexPages(cursor => rpc('thread/searchOccurrences', { threadId, searchTerm, cursor, limit: 20 }))
  const seen = new Set()
  for await (const { data } of pages) {
    for (const [turnId, hits] of Map.groupBy(data, hit => hit.turnId)) {
      const itemIds = [...new Set(hits.map(hit => hit.itemId))].filter(id => !seen.has(id))
      if (!itemIds.length) continue
      for (const id of itemIds) seen.add(id)
      const page = await rpc('thread/items/read', { threadId, turnId, itemIds })
      for (const { item } of page.data) {
        const hit = matchItem(item, term)
        if (hit) return hit
      }
    }
  }
}

/** 只核实当前搜索范围内的候选。空页也带回游标，避免首批全是助手命中时提前结束。 */
export async function searchUserInputs(rpc, params, ids, signal) {
  const { data, nextCursor } = await rpc('thread/search', params)
  const candidates = data.filter(({ thread }) => ids.has(thread.id))
  const items = []
  let failed = false
  // 同一条 App Server 连接复用查询，限制同时解析的会话数。
  for (let i = 0; i < candidates.length; i += 4) {
    signal.throwIfAborted()
    const batch = candidates.slice(i, i + 4)
    const results = await Promise.allSettled(batch.map(({ thread }) => matchThread(rpc, thread, params.searchTerm)))
    signal.throwIfAborted()
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') failed = true
      else if (result.value) items.push({ sessionId: batch[index].thread.id, snippet: result.value })
    }
  }
  return { items, nextCursor, failed }
}
