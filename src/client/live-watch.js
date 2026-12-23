import { watchSubscription } from './web-subscriptions.js'

/** 通过 DSH Gateway 打开目录或会话订阅。两种订阅各自保存重连状态。 */
export function openLiveWatch(threadId, { receive, changeMode, queue, questions, backgroundTerminals, accountRateLimits,
  contextTimeline, itemCursor, checkpoint }, signal, open) {
  if (signal.aborted) return
  const params = new URLSearchParams()
  if (threadId) {
    params.set('threadId', threadId)
    params.set('predictions', '1')
  } else params.set('scope', 'catalog')
  if (threadId && queue) params.set('queue', '1')
  if (threadId && questions) params.set('questions', '1')
  if (threadId && contextTimeline) params.set('contextTimeline', '1')
  if (threadId && itemCursor) params.set('itemCursor', itemCursor)
  if (!threadId && backgroundTerminals) params.set('backgroundTerminals', '1')
  if (!threadId && accountRateLimits) params.set('accountRateLimits', '1')
  watchSubscription(open, 'codex', params, signal, async (data, event, id, active) => {
    if (event === 'history-checkpoint') {
      // 只有先前帧成功投影并保存检查点后，后续连接才可以从这里续读。
      const cursor = id ?? ''
      if (await checkpoint?.(cursor, active) === false) return false
      active.throwIfAborted()
      if (cursor) params.set('itemCursor', cursor)
      else params.delete('itemCursor')
    } else if (!event || event === 'message') {
      return receive(JSON.parse(data), active)
    }
  }, () => changeMode?.('disconnected', signal), active => changeMode?.('connecting', active))
}
