import { acpHistoryTurns } from '../../shared/acp-history.js'
import { grokRequest } from './extensions.mjs'
import { AcpHostError } from './transport.mjs'

const categories = new Set(['task-result', 'instruction-following', 'product-interaction', 'service-stability',
  'resource-cost', 'security-privacy-permission', 'other'])

/** 仅接受已确认的反馈草稿。不能转发任意元数据、终端、附件、trace 许可或请求 ID。 */
export async function submitGrokFeedback(record, input, signal) {
  const { text, category, rating, target } = input
  if (!record.capabilities.grok || input.confirmed !== true || (text != null && typeof text !== 'string')
    || (category != null && !categories.has(category)) || (!text?.trim() && !category && !rating)) {
    throw new AcpHostError('请先确认要发给 Grok 的反馈内容。', 400)
  }
  const params = { session_id: record.info.sessionId, client_type: 'desktop',
    ...(text?.trim() && { feedback_text: text.trim() }), ...(category && { feedback_categories: [category] }) }
  if (rating != null || target != null) {
    // 原生反馈轮号使用 promptIndex。历史变化后不能把旧回复的评价记到最新轮次。
    const turns = acpHistoryTurns(record.snapshot.log, record.capabilities)
    const turn = turns[target?.turn]
    if (!['positive', 'negative'].includes(rating) || !turn?.answered || turn.promptIndex == null
      || turn.promptIndex !== target?.anchor?.targetPromptIndex || turns.length !== target.turnCount) {
      throw new AcpHostError('Grok 回复位置已变化，请重新选择。', 409)
    }
    params.turn_number = turn.promptIndex
    params.rating_type = 'thumbs'
    params.rating_value = rating === 'positive' ? 1 : -1
  }
  const result = await grokRequest(record.transport, 'feedback', params, signal)
  if (!result.success || !['submitted', 'submitted_cleanup_failed', 'local_only'].includes(result.outcome)) {
    throw new AcpHostError('无法确认 Grok 反馈的提交结果，请核对后再操作。')
  }
  return { outcome: result.outcome === 'local_only' ? 'local' : 'submitted' }
}
