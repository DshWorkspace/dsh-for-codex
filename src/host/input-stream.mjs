import { Readable } from 'node:stream'

/** 已授权的旧入口协商流式结果。空结果与中途某个会话读取失败分开表示。 */
export function inputResponse(results, signal, replies) {
  async function* frames() {
    try {
      for await (const batch of results) {
        signal.throwIfAborted()
        // 旧浏览器只理解有用户原话片段的命中。
        const items = replies === true ? batch : batch.filter(item => !item.reply)
        if (items.length) yield Buffer.from('data: ' + JSON.stringify({ items }) + '\n\n')
      }
      yield Buffer.from('data: {"done":true}\n\n')
    } catch {
      if (!signal.aborted) yield Buffer.from('data: {"done":true,"failed":true}\n\n')
    }
  }
  return new Response(Readable.toWeb(Readable.from(frames(), { objectMode: false, signal })), {
    headers: { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store' },
  })
}
