import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { readPage } from '../api.js'
import { afterHistoryPaint } from '../history-pages.js'

/** 每个摘要轮次保留一份已提交的条目顺序和游标。搜索、手动展开与后台补齐复用同一个在途请求。 */
export function createHistoryItems(threadId, rows, state, interacting, enqueue, updateTurn, publishPage) {
  const projection = createSnapshotStore({})
  const partial = new Map()
  let worker

  function publish(turnId) {
    const detail = partial.get(turnId)
    projection.update(current => {
      if (detail) current[turnId] = { loading: Boolean(detail.request), error: detail.error }
      else delete current[turnId]
    })
  }

  function track(turn) {
    partial.get(turn.id)?.request?.controller.abort()
    const beforeItem = turn.historyItemsBefore
    partial.set(turn.id, { ids: beforeItem ? [beforeItem] : [], beforeItem,
      summaryIds: turn.items.map(item => item.id), error: false })
    publish(turn.id)
  }

  function forget(id) {
    partial.get(id)?.request?.controller.abort()
    if (partial.delete(id)) publish(id)
  }

  function cancel() {
    worker?.abort()
    worker = undefined
    for (const [id, detail] of partial) {
      if (!detail.request) continue
      // 保留已消费的游标。新视图可以立即继续，不等待旧 fetch 返回。
      const { controller } = detail.request
      detail.request = undefined
      controller.abort()
      publish(id)
    }
  }

  /** 已显示的摘要从新到旧补齐，每页之间让浏览器绘制。 */
  function schedule(view) {
    if (worker || !partial.size || view.aborted) return
    const nextTurn = () => rows.findLast(({ id }) => partial.get(id)?.error === false)
    if (!nextTurn()) return
    const pending = new AbortController()
    worker = pending
    const lifetime = AbortSignal.any([view, pending.signal])
    void (async () => {
      try {
        while (!lifetime.aborted) {
          await afterHistoryPaint(lifetime)
          const row = nextTurn()
          if (!row || lifetime.aborted) break
          await load(row.id, lifetime, false)
        }
      } finally {
        if (worker === pending) worker = undefined
      }
    })()
  }

  async function load(turnId, view, manual = true) {
    const detail = partial.get(turnId)
    if (!detail || !view || view.aborted) return false
    if (detail.request) {
      if (manual) detail.request.manual = true
      return detail.request.promise
    }
    const request = { controller: new AbortController(), manual }
    const lifetime = AbortSignal.any([view, request.controller.signal])
    const { cursor, beforeItem } = detail
    const descending = state.getSnapshot().historyMode === 'paginated'
    detail.error = false
    detail.request = request
    request.promise = Promise.resolve().then(async () => {
      try {
        const page = await readPage('history-items', { threadId, turnId, ...(cursor && { cursor }),
          ...(descending && { sortDirection: 'desc' }), ...(!cursor && beforeItem && { beforeItem }) }, lifetime)
        if (cursor && page.nextCursor === cursor) throw new Error('Codex 返回了重复的分页游标。')
        // 排队前让出主线程，手动展开或搜索可以接管自动读取。
        if (!request.manual && interacting()) await afterHistoryPaint(lifetime, () => !request.manual && interacting())
        return await enqueue(async () => {
          if (partial.get(turnId) !== detail || detail.request !== request) return false
          const pageIds = page.data.map(item => item.id)
          const ids = descending ? pageIds.reverse().concat(detail.ids) : detail.ids.concat(pageIds)
          const order = descending && page.nextCursor
            ? detail.summaryIds.filter(id => !ids.includes(id)).concat(ids) : ids
          try {
            await updateTurn({ id: turnId, itemsView: page.nextCursor ? 'summary' : 'full' }, page.data, order, lifetime)
          } catch {
            if (!lifetime.aborted) detail.error = true
            return false
          }
          if (lifetime.aborted || partial.get(turnId) !== detail) return false
          detail.ids = ids
          detail.cursor = page.nextCursor
          if (!page.nextCursor) partial.delete(turnId)
          publishPage(request.manual)
          return true
        }, lifetime)
      } catch {
        if (!lifetime.aborted) detail.error = true
        return false
      } finally {
        // 取消后旧请求可能晚于同一游标的新请求返回，不能清空后者的加载标记。
        if (detail.request === request) {
          detail.request = undefined
          if (partial.get(turnId) === detail || !partial.has(turnId)) publish(turnId)
        }
      }
    })
    publish(turnId)
    return request.promise
  }

  return { projection, has: id => partial.has(id), track, forget, cancel, schedule, load }
}
