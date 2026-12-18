import { projectQuestionHistory, questionItem, turnQuestions } from './questions.js'

function isSettled(status) {
  return status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'declined'
}

function nativeItem(item) {
  if (item.type !== 'reasoning' || !Object.hasOwn(item, 'content')) return item
  const { content, ...publicSummary } = item
  return publicSummary
}

function itemIsOlder(previous, item) {
  return (previous.completedAtMs != null && (item.completedAtMs == null || item.completedAtMs < previous.completedAtMs))
    || (isSettled(previous.status) && item.status === 'inProgress')
}

// thread/resume 可重放插话前被打断的消息，保留其原始开始时间。只在确认用户输入更晚时丢弃残句。
function canPreview(record, itemId, startedAtMs) {
  return record.turn.status === 'inProgress' && !record.ids.has(itemId)
    && (startedAtMs == null || startedAtMs >= record.latestUserAt)
}

/** 按原生 ID 合并会话持有的轮次。条目数组随更新复用，变更结果保留被替换的条目及其最早位置。 */
export function createLiveTranscript() {
  const byId = new Map()
  const previews = new Map()
  let questionHistory

  /** 文字可能先于轮首记录到达。只缓存预览，直到历史确认轮次后才允许投影和交互。 */
  function receiveText({ turnId, itemId, startedAtMs, text, delta }) {
    const record = byId.get(turnId)
    if (record && !canPreview(record, itemId, startedAtMs)) return
    const pending = previews.get(turnId)
    if (text === '') {
      if (!pending?.delete(itemId)) return
      if (!pending.size) previews.delete(turnId)
    } else if (text !== undefined) {
      const messages = pending ?? new Map()
      messages.set(itemId, { itemId, startedAtMs, text })
      if (!pending) previews.set(turnId, messages)
    } else {
      const message = pending?.get(itemId)
      if (!message) return
      message.text += delta
    }
    return record?.turn
  }

  /** 断线或切换视图时只重绘确实展示过临时文字的轮次。 */
  function clearPreviews() {
    const affected = []
    for (const id of previews.keys()) {
      const record = byId.get(id)
      if (record) affected.push(record.turn)
    }
    previews.clear()
    return affected
  }

  /** 合并原生条目。投影失败时，可在下一次合并前回退本次修改。 */
  function reconcile(turn, updates = turn.items ?? [], prefixIds) {
    const record = byId.get(turn.id)
    const { items = [], ...previous } = record?.turn ?? {}
    const { items: _snapshotItems, ...metadata } = turn
    const next = { status: 'inProgress', ...previous, ...metadata }
    if (isSettled(previous.status) && next.status === 'inProgress') next.status = previous.status
    for (const field of ['startedAt', 'completedAt', 'durationMs', 'rootTurnId']) {
      if (next[field] == null && previous[field] != null) next[field] = previous[field]
    }

    const ids = record?.ids ?? new Map()
    const changes = new Map()
    const originalLength = items.length
    const pending = previews.get(turn.id)
    function rollback() {
      for (const [index, previous] of changes) {
        if (index < originalLength) items[index] = previous
        else ids.delete(items[index].id)
      }
      items.length = originalLength
      if (pending) previews.set(turn.id, pending)
      if (record) byId.set(turn.id, record)
      else byId.delete(turn.id)
      questionHistory = undefined
    }

    let firstChanged = Infinity
    let latestUserAt = record?.latestUserAt ?? -Infinity
    try {
      for (const update of updates) {
        const item = nativeItem(update)
        const index = ids.get(item.id) ?? items.length
        const current = items[index]
        if (current && (itemIsOlder(current, item) || JSON.stringify(current) === JSON.stringify(item))) continue
        if (!changes.has(index)) changes.set(index, current)
        firstChanged = Math.min(firstChanged, index)
        ids.set(item.id, index)
        items[index] = item
        if (item.type === 'userMessage') {
          // 详情从后往前补页，较早的输入不能把时间边界往回移。
          latestUserAt = Math.max(latestUserAt, item.startedAtMs ?? item.completedAtMs ?? -Infinity)
        }
      }
      if (record && !changes.size && !prefixIds && JSON.stringify(next) === JSON.stringify(previous)) return
      // 摘要中的最终答复先于详情到达。以原生详情顺序重排已读前缀，同时保留摘要和实时尾部。
      let orderedItems = items
      let orderedIds = ids
      if (prefixIds) {
        const prefix = new Set(prefixIds)
        orderedItems = [...prefix].map(id => items[ids.get(id)]).concat(items.filter(item => !prefix.has(item.id)))
        orderedIds = new Map(orderedItems.map((item, index) => [item.id, index]))
        const moved = orderedItems.findIndex((item, index) => items[index] !== item)
        if (moved !== -1) firstChanged = Math.min(firstChanged, moved)
      }
      const merged = { ...next, items: orderedItems }
      const changed = [...changes].map(([index, previous]) => ({ item: items[index], previous }))
      let questions = record?.questions
      const questionsChanged = changed.some(({ item, previous }) => questionItem(item) || questionItem(previous))
      if (questionsChanged) {
        const records = turnQuestions(merged)
        if (questions || records.length) {
          questions = records.length ? records : undefined
          questionHistory = undefined
        }
      }
      const updated = { turn: merged, ids: orderedIds, latestUserAt, questions }
      // 轮次详情可能晚于预览补齐插话。保留原集合，投影失败时随该轮的输入时间一起回滚。
      if (pending) {
        const remaining = new Map([...pending].filter(([id, message]) => canPreview(updated, id, message.startedAtMs)))
        if (remaining.size) previews.set(turn.id, remaining)
        else previews.delete(turn.id)
      }
      byId.set(turn.id, updated)
      return { turn: merged, firstChanged, changes: changed, questionsChanged, rollback }
    } catch (error) {
      rollback()
      throw error
    }
  }

  return {
    reconcile,
    getTurn: id => byId.get(id)?.turn,
    get questionHistory() {
      return questionHistory ??= projectQuestionHistory([...byId.values()].map(record => record.questions).filter(Boolean))
    },
    receiveText, clearPreviews,
    previewsFor: id => previews.get(id)?.values(),
    forgetTurn(id) {
      if (byId.get(id)?.questions) questionHistory = undefined
      previews.delete(id)
      byId.delete(id)
    },
  }
}
