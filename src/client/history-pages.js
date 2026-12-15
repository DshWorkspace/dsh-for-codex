import { EventSourceParserStream } from 'eventsource-parser/stream'
import { mergePages } from '../shared/pages.js'
import { replayTurn } from '../shared/history-projection.js'

/** 补到与缓存相交的页面后一次性合并，离线跨过很多页时避免重复复制已收集的轮次。 */
export async function readReconnectWindow(page, hasRows, getTurn, loadPage, replaying, signal) {
  const pages = [page.data]
  const visited = new Set()
  let cursor = page.nextCursor
  while (hasRows && page.data.length && cursor && !pages.at(-1).some(turn => getTurn(turn.id))) {
    if (visited.has(cursor)) throw new Error('Codex 返回了重复的分页游标。')
    visited.add(cursor)
    const earlier = await loadPage(cursor, signal)
    pages.push(replaying ? earlier.data.map(replayTurn) : earlier.data)
    cursor = earlier.nextCursor
  }
  const recent = mergePages([], pages.flat().reverse())
  const start = recent.findIndex(turn => getTurn(turn.id))
  return { cursor, anchorId: recent[start]?.id, refreshed: recent.slice(Math.max(0, start)) }
}

/** 等当前轮交付完成后再读取下一轮，避免在浏览器中累计待投影的历史。 */
export async function readOlderHistory(threadId, cursor, limit, receive, signal) {
  const url = new URL('api/codex/history-older', document.baseURI)
  url.search = new URLSearchParams({ threadId, cursor, limit }).toString()
  const response = await fetch(url, { cache: 'no-store', signal })
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('无法读取更早的 Codex 历史。')
  }
  const frames = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
  for await (const frame of frames) {
    signal.throwIfAborted()
    const { page, done, error } = JSON.parse(frame.data)
    if (error) throw new Error(error)
    if (await receive(page) === false || done) return
  }
  throw signal.reason ?? new Error('Codex 历史在读取完成前中断。')
}

/** 后台交付优先让出输入和滚动时段，单批最多额外等约 750 毫秒，隐藏页面等恢复或取消。 */
export function afterHistoryPaint(signal, interacting) {
  if (signal.aborted || typeof requestAnimationFrame !== 'function') return Promise.resolve()
  return new Promise(resolve => {
    const deadline = performance.now() + 750
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(check) })
    function check() {
      if (interacting?.() && performance.now() < deadline) frame = requestAnimationFrame(check)
      else finish()
    }
    function finish() {
      cancelAnimationFrame(frame)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}
