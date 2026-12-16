import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { json } from 'node:stream/consumers'
import { isComposerImageUrl } from '../shared/composer-images.js'

/** 嵌套 ImageView 没有外层调用 ID。并行调用归属不明确时，整批都不能再用顺序推断。 */
export function recordImageView(pendingCalls, id) {
  const calls = [...pendingCalls.values()].filter(call => call.name === 'exec' || call.name === 'view_image')
  const owner = calls.find(call => call.id === id) ?? (calls.length === 1 ? calls[0] : undefined)
  if (!owner || !id) {
    for (const call of calls) call.views = null
  } else if (owner.views !== null) {
    owner.views ??= []
    owner.views.push(id)
  }
}

function outputImages(output) {
  return Array.isArray(output) ? output.filter(part => part?.type === 'input_image') : []
}

/** 仅保留原始返回行的位置。先按整批核对数量，不能跳过坏图后把后续图片向前错配。 */
export function indexImageViews(images, turn, call, result, location) {
  const turnId = result.internal_chat_message_metadata_passthrough?.turn_id
  if (turnId && turnId !== turn.id) return
  const parts = outputImages(result.output)
  if (parts.length !== call.views.length) return
  const refs = { ...turn.imageViews }
  for (const [index, id] of call.views.entries()) {
    if (refs[id]) images.delete(refs[id])
    const key = randomUUID()
    images.set(key, { ...location, callId: call.id, index })
    refs[id] = key
  }
  turn.imageViews = refs
  return true
}

/** 浏览器只提交当前订阅签发的引用，不能指定会话文件、读取范围或外部图片地址。 */
export function createImageViewRoute(images) {
  const noStore = { 'Cache-Control': 'no-store' }
  const missing = () => new Response(null, { status: 404, headers: noStore })
  return {
    path: '/api/codex/image-view', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      const key = new URL(request.url).searchParams.get('id')
      const ref = images.get(key)
      if (!ref) return missing()
      try {
        const { path, start, end, callId, index } = ref
        const { type, payload } = await json(createReadStream(path, { start, end, signal: request.signal }))
        // 订阅可能已经回退或换了历史文件，过期的位置不能指向其他调用。
        if (images.get(key) !== ref || type !== 'response_item' || payload?.call_id !== callId) return missing()
        const parts = outputImages(payload.output)
        const url = parts[index]?.image_url
        if (!isComposerImageUrl(url)) return missing()
        return new Response(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'), { headers: {
          ...noStore, 'Content-Type': url.slice(5, url.indexOf(';')), 'X-Content-Type-Options': 'nosniff',
          'X-Codex-Image-Match': parts.length > 1 ? 'order' : 'single',
        } })
      } catch {
        return missing()
      }
    },
  }
}
