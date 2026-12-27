import { acpHistorySupport, acpHistoryTurns } from '../../shared/acp-history.js'
import { acpMessageText } from '../../shared/acp-messages.js'
import { messageAnchor } from '../native-dsh/message-anchor.js'
import { searchResultLimit } from '../thread-search.js'

/** 对话内查找使用同一份 DSH 投影及锚点，分页不重复加载或启动 Agent。 */
export function searchAcpMessages(entries, query, cursor = 0) {
  const data = []
  if (!query) return { data }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
  let count = 0
  for (const { event } of entries) {
    const target = messageAnchor(event)
    if (!target) continue
    const message = event.data.message ?? event.data
    const text = acpMessageText(message.content)
    for (const match of text.matchAll(pattern)) {
      if (count++ < cursor) continue
      if (data.length === searchResultLimit) return { data, nextCursor: count - 1 }
      const left = Math.max(0, match.index - 64)
      const right = Math.min(text.length, match.index + match[0].length + 64)
      const prefix = left ? '... ' : ''
      const snippet = prefix + text.slice(left, right) + (right < text.length ? ' ...' : '')
      const start = match.index - left + prefix.length
      data.push({ itemId: message.id, turnId: event.data.turn ?? message.id,
        snippet, snippetMatchRange: { start, end: start + match[0].length }, target })
    }
  }
  return { data }
}

/** 将 DSH 的消息位置映射回原生锚点。网页只带回已收到的锚点，Host 会再次核对。 */
export function attachAcpHistory(binding, capabilities, action, restore) {
  const { session, eventSource } = binding
  let turns = []
  let entries
  let bySeq
  let byReply
  function index() {
    const current = eventSource.getSnapshot().entries
    if (current === entries) return
    entries = current
    bySeq = new Map()
    byReply = new Map()
    const byPosition = new Map(turns.map(turn => [turn.start, turn]))
    let turn
    for (const { event } of entries) {
      if (event.type === 'user/message') {
        const matched = byPosition.get(event.data.source?.acpPosition)
        if (!matched) continue
        turn = matched
      }
      if (turn) {
        bySeq.set(event.seq, turn)
        if (event.type === 'assistant/message') byReply.set(event.data.message.id, turn)
      }
      if (event.type === 'turn/end') turn = undefined
    }
  }

  function anchor(turn, key) {
    const caps = capabilities.getSnapshot()
    if (turn?.[key] && acpHistorySupport(caps)[key]) {
      const result = { turn: turn.index, turnCount: turns.length, anchor: turn[key] }
      // 确认框和编辑器可能跨过其他客户端的回退重发，必须保留打开时的历史末端。
      if (caps.opencode && key === 'rewind') {
        result.headTurnId = turns.at(-1).headTurnId
        if (!result.headTurnId) return
      }
      return result
    }
  }
  function input(turn) {
    const beforeTurnId = anchor(turn, 'rewind')
    if (!beforeTurnId) return
    const content = turn.content
    return {
      beforeTurnId, headTurnId: turns.length,
      text: acpMessageText(content),
      hasAttachments: content.some(part => part.type !== 'text'),
    }
  }

  Object.assign(session, {
    searchMessages: (query, cursor) => searchAcpMessages(eventSource.getSnapshot().entries, query, cursor),
    findMessage: hit => hit.target,
    turnAtEnd(seq) {
      index()
      return anchor(bySeq.get(seq), 'fork')
    },
    editableInput(turn, seq) {
      index()
      return input(bySeq.get(seq))
    },
    finishedTurnOfReply(id) {
      index()
      return anchor(byReply.get(id), 'rewind')
    },
    latestTurnId: () => turns.length,
    async rewindHistory(target, text, requestId) {
      const original = turns[target.turn]
      if (target.turnCount !== turns.length || !original) throw new Error('历史已更新，请重新选择轮次。')
      if (text !== undefined) await restore()
      await action('rewind', { ...target, ...(text !== undefined && { text, requestId }) })
    },
  })
  return (log, parsed) => {
    entries = undefined
    turns = parsed ?? acpHistoryTurns(log, capabilities.getSnapshot())
  }
}
