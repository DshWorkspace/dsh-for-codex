import { userInputText } from '../../shared/user-input.js'
import { messageAnchor } from './message-anchor.js'

/** 计划、搜索、分支与编辑都定位到当前窗口中的原生条目。只有查询正文才按需补页。 */
export function createHistoryNavigation(rows, transcript, partialTurns, loadTurn, loadHistoryDetails) {
  function planMarkdown(turnId, itemId) {
    return transcript.getTurn(turnId)?.items.find(item => item.type === 'plan' && item.id === itemId)?.text
  }

  /** 定位命中消息，沿用聊天的历史页和现有阅读窗口。 */
  async function findMessage({ turnId, itemId }, requestSignal) {
    const row = await loadTurn(turnId, requestSignal)
    while (row && !requestSignal?.aborted) {
      for (const { event } of row.entries) {
        if ((event.data.message?.id ?? event.data.id) !== itemId) continue
        if (partialTurns.has(turnId) && transcript.getTurn(turnId)?.items.some(item => item.id === itemId && item.historyPreview)) break
        const anchor = messageAnchor(event)
        if (anchor) return anchor
      }
      if (!partialTurns.has(turnId) || !await loadHistoryDetails(turnId)) return
    }
  }

  function turnAtEnd(seq) {
    return rows.find(({ entries }) => {
      const { event } = entries.at(-1)
      return event.type === 'turn/end' && event.seq === seq
    })?.id
  }

  function rowAtTurn(turn) {
    return rows.find(({ entries }) => entries[0].event.data.turn === turn)
  }

  function finishedTurnOfReply(messageId) {
    return rows.find(({ entries }) => entries.at(-1).event.type === 'turn/end' && entries.some(({ event }) =>
      event.type === 'assistant/message' && event.data.message.id === messageId))?.id
  }

  function latestTurnId() {
    return rows.at(-1)?.id
  }

  function editableInput(turn, sequence) {
    const row = rowAtTurn(turn)
    const source = transcript.getTurn(row?.id)
    if (!source || source.status === 'inProgress' || partialTurns.has(source.id)) return
    const input = row.entries.find(({ event }) => event.type === 'user/message' && event.data.source.kind !== 'agent-message')?.event
    const message = source.items.find(item => item.type === 'userMessage')
    // 问答可在轮首投影为问答卡，后续第一个可见的普通气泡仍然属于插话。
    if (!message || input?.seq !== sequence || input?.data.id !== message.id) return
    return { beforeTurnId: source.id, itemId: message.id, text: userInputText(message.content), headTurnId: latestTurnId(),
      hasAttachments: input.data.content.some(part => part.type !== 'text') }
  }

  return {
    planMarkdown,
    async readPlanMarkdown(turnId, itemId, requestSignal) {
      await loadTurn(turnId, requestSignal)
      let markdown = planMarkdown(turnId, itemId)
      while (markdown === undefined && !requestSignal?.aborted && partialTurns.has(turnId)) {
        if (!await loadHistoryDetails(turnId)) break
        markdown = planMarkdown(turnId, itemId)
      }
      return markdown
    },
    findMessage, turnAtEnd, finishedTurnOfReply, latestTurnId, editableInput,
  }
}
