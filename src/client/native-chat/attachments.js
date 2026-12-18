import { fileMediaUrl } from '@deepseek-ai/dsh-util-workspace-path'
import { generatedImageUrl } from '../../shared/composer-images.js'

/** 由原生消息及其内容位置得到当前会话内稳定的附件 ID。 */
export function inlineAttachmentId(itemId, index) {
  return `codex:${itemId}:${index}`
}

/** 待发插话和历史重发沿用已解码的预览，原生队列或历史被移除后仍可显示。 */
export function submissionAttachments(content, images) {
  return content.flatMap(part => {
    if (part.type === 'image') return [{ type: 'image', value: { previewUrl: images.get(part.attachment.attachmentId).url } }]
    if (part.type === 'file') return [{ type: 'file', value: part.attachment }]
    return []
  })
}

async function imageDimensions(url) {
  const image = new Image()
  image.src = url
  await image.decode()
  return { width: image.naturalWidth, height: image.naturalHeight }
}

/** 工具行与原图预览共享同一份图片。历史引用过期或图片损坏时再尝试同源文件。 */
export async function readImageView(base, path, imageId, signal, generated) {
  const saved = imageId && new URL('api/codex/image-view?' + new URLSearchParams({ id: imageId }), base)
  const file = path && fileMediaUrl(base, path)
  for (const source of [generatedImageUrl(generated), saved, file]) {
    if (signal.aborted) break
    if (!source) continue
    let url
    try {
      const response = await fetch(source, { signal, cache: 'no-store' })
      if (!response.ok) continue
      const blob = await response.blob()
      signal.throwIfAborted()
      url = URL.createObjectURL(blob)
      const dimensions = await imageDimensions(url)
      signal.throwIfAborted()
      signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true })
      const ordered = response.headers.get('x-codex-image-match') === 'order'
      return {
        url,
        source: source === file ? 'file' : ordered ? 'order' : 'single',
        attachment: { attachmentId: url, name: path?.split(/[/\\]/).at(-1) ?? `image.${blob.type.split('/')[1]}`,
          mediaType: blob.type, bytes: blob.size, ...dimensions },
        loadImage: async () => url,
      }
    } catch {
      if (url) URL.revokeObjectURL(url)
    }
  }
  return null
}

async function decodeAttachment(attachmentId, url, signal) {
  try {
    const response = await fetch(url, { signal })
    const mediaType = response.headers.get('content-type').split(';', 1)[0]
    const data = new Uint8Array(await response.arrayBuffer())
    return [attachmentId, {
      attachment: { attachmentId, mediaType, bytes: data.byteLength, ...await imageDimensions(url) },
      data, url,
    }]
  } catch {
    // 无法解码的附件仍由消息视图显示原有的附件文字。
    return null
  }
}

/** 将消息中的内嵌图片转换为 DSH 附件，允许队列刷新复用同一份图片数据。 */
export function readInlineUserImages(itemId, content, signal, previous) {
  const pending = []
  for (const [index, part] of content.entries()) {
    if (part.type !== 'image' || !/^data:image\//i.test(part.url)) continue
    const id = inlineAttachmentId(itemId, index)
    const cached = previous?.get(id)
    pending.push(cached?.url === part.url ? [id, cached] : decodeAttachment(id, part.url, signal))
  }
  return Promise.all(pending)
}

/** 为当前页面已有的内嵌图片准备原生 DSH 附件引用与内存中的字节。 */
export async function readInlineCodexAttachments(turns, signal) {
  const messages = turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage'))
  const images = await Promise.all(messages.map(item => readInlineUserImages(item.id, item.content, signal)))
  return new Map(images.flat().filter(Boolean))
}
