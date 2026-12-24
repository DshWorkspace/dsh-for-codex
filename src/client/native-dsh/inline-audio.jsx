import { MarkdownText, useMarkdownDelegate } from '@deepseek-ai/dsh-client-ui-primitives'
import { parseFileLink } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/file-link.ts'
import { markdownLabels } from '@deepseek-ai/dsh-client-ui-chat/src/client/markdown-labels.ts'
import { parse, postprocess, preprocess } from 'micromark'
import { useMemo, useState } from 'react'
import { markdownLiteral } from '../native-chat/questions.js'
import { adaptSlot } from './slot-adapter.js'

const slot = 'conversation.chat.markdown.fence'
const locale = 'codex.audio'
const labels = { zh: { failed: '音频无法播放' }, en: { failed: 'Audio playback unavailable' } }
// 与 Visualize 一样，只接受本次渲染生成的语言键，避免把用户的代码示例当成播放器。
const audioFence = `codex-audio-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`
const audioPath = /\.(?:wav|mp3|m4a|aac|ogg|oga|opus|flac)$/i
// Sound 会直接写入绝对路径。与 DSH 的本地图片规则一致，仅对单独一段的明确路径容许未转义的空格。
const barePath = /^!\[([^\]\r\n]*)\]\(((?:\/(?!\/)|[a-z]:[\\/])[^\r\n<>()[\]"']+)\)$/i

/** 消息中的文件路径已经按轮次目录展开。只替换独立成行的 Markdown 图片节点。 */
function audioMarkdown(text) {
  if (!text.includes('![')) return text
  const events = postprocess(parse().document().write(preprocess()(text, undefined, true)))
  let image
  let title
  let offset = 0
  let result = ''
  function embed(token, label, destination) {
    const file = parseFileLink(destination)
    if (!file || /^[/\\]{2}/.test(file.path) || !audioPath.test(file.path)) return
    result += text.slice(offset, token.start.offset)
    result += `\n\n\`\`\`${audioFence}\n${JSON.stringify({ path: file.path, title: label.trim() })}\n\`\`\`\n\n`
    offset = token.end.offset
  }
  for (const [kind, token] of events) {
    if (kind === 'exit') {
      if (token === image) image = undefined
      continue
    }
    if (token.type === 'paragraph' || token.type === 'image') {
      const start = token.start.offset
      if (token.start.line !== token.end.line || !text.startsWith('![', start)
        || !/^ {0,3}$/.test(text.slice(start - token.start.column + 1, start))
        || !/^[ \t]*(?:\r?\n|$)/.test(text.slice(token.end.offset))) continue
      if (token.type === 'paragraph') {
        const match = barePath.exec(text.slice(start, token.end.offset))
        if (match?.[2].includes(' ')) embed(token, match[1], match[2])
        continue
      }
      image = token
      title = undefined
    }
    if (!image) continue
    // 标签里也能嵌套链接，只读与外层图片同时结束的目标。
    if (token.type === 'resource' && token.end.offset === image.end.offset) {
      title = text.slice(image.start.offset + 2, token.start.offset - 1)
    }
    if (title === undefined || token.type !== 'resourceDestinationString') continue
    embed(image, title, text.slice(token.start.offset, token.end.offset))
  }
  return result + text.slice(offset)
}

function AudioPlayer({ path, title, t, chat }) {
  const { fileImages } = useMarkdownDelegate()
  const [failed, setFailed] = useState(false)
  // 复用当前会话的目录解析和 DSH 认证文件地址，不直接将模型给出的地址交给浏览器。
  const src = fileImages?.resolve(path)
  const name = path.split(/[/\\]/).at(-1)
  if (!src || failed) return <MarkdownText labels={markdownLabels(chat)}
    text={`${t('failed')} · [${markdownLiteral(name)}](<${encodeURIComponent(path)}>)`} />
  return <audio controls preload="none" src={src} aria-label={title || name} onError={() => setFailed(true)} />
}

/** 仅向原生助手视图传递展示副本，复制、搜索和导出继续使用消息原文。 */
export function installInlineAudio(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const chat = ctx.locale.bind('chat')
  ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'codex-inline-audio', key: audioFence, locale },
    ({ sessionId, streaming, code, children, t }) => {
      if (streaming || !ownsSession(sessionId)) return children
      const { path, title } = JSON.parse(code)
      return <AudioPlayer key={path} path={path} title={title} t={t} chat={chat} />
    }))
  adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === 'assistant-step', (inject, Native) => ({
    inject,
    component(props) {
      const { sessionId, groupPart, node } = props
      const display = useMemo(() => {
        if (node.data.status !== 'settled' || groupPart === 'reasoning' || !ownsSession(sessionId)) return node
        let blocks
        for (const [index, block] of node.data.blocks.entries()) {
          if (block.kind !== 'text') continue
          const text = audioMarkdown(block.text)
          if (text === block.text) continue
          blocks ??= node.data.blocks.slice()
          blocks[index] = { ...block, text }
        }
        return blocks ? { ...node, data: { ...node.data, blocks } } : node
      }, [sessionId, groupPart, node])
      return <Native {...props} node={display} />
    },
  }))
}
