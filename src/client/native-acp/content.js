import { inlineAttachmentId, readInlineUserImages } from '../native-chat/attachments.js'
import { acpFileBlock } from '../../shared/acp-files.js'
import { scopeTurnFile } from '../native-chat/file-links.js'
import { toDiffHunks } from '../file-change.js'

function parts(entry) {
  if (entry.content) return entry.content
  const part = entry.update?.content
  if (Array.isArray(part)) return part.map(item => item.type === 'content' ? item.content : item)
  return part ? [part] : []
}

/** 用 DSH 现有图片缓存解码内联内容。只为当前快照保留引用，相同位置内容变化时重新解码。 */
export async function acpAttachments(log, queue, signal, previous, from = 0) {
  const pending = []
  function collect(id, entry) {
    const content = parts(entry)
    if (!content.some(part => part?.type === 'image')) return
    pending.push(readInlineUserImages(id, content.map(part => part.type === 'image'
      ? { type: 'image', url: 'data:' + part.mimeType + ';base64,' + part.data } : part), signal, previous))
  }
  for (let index = from; index < log.length; index++) collect('acp:' + index, log[index])
  for (const entry of queue) collect('queue:' + entry.requestId, entry)
  const images = new Map()
  if (from) for (const [id, image] of previous) {
    if (id.startsWith(inlineAttachmentId('acp', ''))) images.set(id, image)
  }
  for (const row of (await Promise.all(pending)).flat()) if (row) images.set(...row)
  return images
}

export function contentBlocks(entry, key, attachments) {
  return parts(entry).flatMap((part, index) => {
    if (part?.type === 'text') return [{ type: 'text', text: part.text }]
    if (part?.type === 'image') {
      const value = attachments.get(inlineAttachmentId(key, index))
      return [value ? { type: 'image', attachment: value.attachment } : { type: 'text', text: '[图片]' }]
    }
    const file = acpFileBlock(part)
    return file ? [file] : []
  })
}

/** 标准文本差异、AIR 精确补丁和 v2 文件变更统一交给 DSH 的编辑行与轮次汇总。 */
export function acpChanges(content, cwd) {
  return (content ?? []).flatMap(item => {
    if (item.type !== 'diff') return []
    const patch = item._meta?.jetbrains?.air?.diffPatch ?? item.patch
    return (item.changes ?? [item]).flatMap(change => {
      const path = scopeTurnFile(change.path, cwd)
      if (!path) return []
      if (patch?.format === 'git_patch' && typeof patch.text === 'string') {
        const diffs = toDiffHunks({ path, kind: { type: 'update' }, diff: patch.text })
        return [{ path, diffs: diffs ?? [], ...(!diffs && { raw: patch.text }) }]
      }
      if (typeof item.newText === 'string') return [{ path, diffs: [{ path, oldText: item.oldText ?? null, newText: item.newText }] }]
      return [{ path, diffs: [], raw: path }]
    })
  })
}

/** 终端输出在 v1 扩展里是文本快照，在 v2 中是 Base64 字节。 */
export function observeTerminal(terminals, update) {
  const id = update.terminalId
  if (!id) return
  const data = update.output?.data ?? update.data
  if (typeof data !== 'string') return
  try {
    const previous = update.sessionUpdate === 'terminal_update' ? '' : terminals.get(id) ?? ''
    terminals.set(id, previous + new TextDecoder().decode(Uint8Array.from(atob(data), char => char.charCodeAt(0))))
  } catch { /* 无效的终端帧不影响工具原生输出。 */ }
}
