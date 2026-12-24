import { acpContentParts, acpMessageText } from '../../shared/acp-messages.js'
import { antigravityArtifactInputs, antigravityParentSteps } from './antigravity-outcome.mjs'

function artifactName(uri) {
  try {
    const name = new URL(uri).pathname.split('/').at(-1)
    if (name) return decodeURIComponent(name)
  } catch { /* 无法解析时仍保留原始名称。 */ }
  return uri
}

// 图片下标指向本条输入的内容块。缺图时保留选区位置，不能把下一条截图移过来。
function artifactMessage(artifacts, request) {
  const files = new Map()
  const content = [{ type: 'text', text: '' }]
  function image(media) {
    if (!media?.data.length || !/^image\/(?:png|jpeg|webp|gif)$/i.test(media.mimeType)) return { image: null }
    const index = content.length
    content.push({ type: 'image', mimeType: media.mimeType, data: Buffer.from(media.data).toString('base64') })
    return { image: index }
  }
  for (const { uri, comment, file, target, approval } of artifacts) {
    if (!uri || (!file && !target)) return
    if (!files.has(uri)) files.set(uri, { name: artifactName(uri), comments: [] })
    const group = files.get(uri)
    if (approval === 1) group.approved = true
    const selections = []
    if (file?.media) selections.push(image(file.media))
    for (const item of target?.items ?? []) {
      if (item.text) selections.push({ text: item.text.content })
      else if (item.image) selections.push(image(item.image.cropped))
      else return
    }
    if (comment || selections.length) group.comments.push({ text: comment, selections })
    else if (approval !== 1) return
  }

  // 复制、检索和 Markdown 导出共用可读正文。显示时按原生选区还原对应的附件。
  const groups = [...files.values()]
  const lines = []
  for (const { name, approved, comments } of groups) {
    lines.push(approved ? '已批准 · ' + name : name)
    for (const { text, selections } of comments) {
      for (const part of selections) if (part.text) lines.push('> ' + part.text.replaceAll('\n', '\n> '))
      if (text) lines.push(text)
    }
  }
  if (request) lines.push('', request)
  content[0].text = lines.join('\n')
  return { content, artifacts: { groups, request } }
}

/** 仅处理 agy 在 USER_REQUEST 之前写入的评论。普通用户粘贴的同名文本仍在请求体内。 */
export function projectAntigravityArtifacts(home, sessionId, candidates) {
  const inputs = antigravityArtifactInputs(home, sessionId, candidates)
  for (const { entry, request } of candidates) {
    const artifacts = inputs?.get(entry)
    if (!artifacts) continue
    const message = artifactMessage(artifacts, request)
    if (!message) continue
    entry.update.content = message.content
    entry.agyArtifacts = message.artifacts
  }
}

// 只比较重放与本机日志共有的消息和调用。工具回执、进度等通知的数量和顺序可能不同。
function* anchors(log) {
  for (const [index, entry] of log.entries()) {
    const { update } = entry
    if (!update || update.childSessionId) continue
    const kind = update.sessionUpdate.replace(/_chunk$/, '')
    if (kind === 'tool_call') yield { index, kind, text: update.name ?? update.title }
    else if (['user_message', 'agent_message', 'agent_thought'].includes(kind)) {
      const text = acpMessageText(acpContentParts(entry)).trim()
      if (text || kind === 'user_message') yield { index, kind, text }
    }
  }
}

/** agy 1.6.1 的 session/load 省略纯评论输入。逐条对齐后一次性补入，不能只减去评论数
 * 来放行缺失的普通输入。带正文的评论沿用同一轮，已核对的附件随原输入一并恢复。 */
export function restoreAntigravityArtifacts(home, sessionId, previous, replay) {
  if (!previous.some(entry => entry.agyArtifacts)) return true
  const loaded = anchors(replay)
  let next = loaded.next().value
  let parents
  const edits = []
  for (const { index, kind, text } of anchors(previous)) {
    if (!next) return false
    const entry = previous[index]
    if (entry.agyArtifacts) {
      const request = entry.agyArtifacts.request.trim()
      const present = next.kind === kind && (next.text === text || next.text === request)
      if (!present && (request || next.kind === 'user_message')) return false
      edits.push({ index: next.index, present, entry })
      if (!present) continue
    } else if (kind !== next.kind) return false
    else if (text !== next.text) {
      // 分支重写了日志中的 brain 目录，ACP 仍可返回祖先的原链接。只允许已确认的继承范围。
      if (kind !== 'agent_message' && kind !== 'agent_thought') return false
      parents ??= antigravityParentSteps(home, sessionId)
      let original = next.text
      for (const [parent, through] of parents) {
        if (Number(entry.update.messageId) <= through) original = original.replaceAll('/brain/' + parent + '/', '/brain/' + sessionId + '/')
      }
      if (text !== original) return false
    }
    next = loaded.next().value
  }
  for (const { index, present, entry } of edits.reverse()) replay.splice(index, present ? 1 : 0, entry)
  return true
}
