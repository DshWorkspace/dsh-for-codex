import { readFamilyRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/read-family-row.tsx'
import { useEffect, useState } from 'react'
import { readImageView } from '../native-chat/attachments.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.imageView'
const labels = {
  zh: { loading: '正在加载图片…', single: '会话记录', order: '会话记录（按返回顺序匹配）', file: '当前文件' },
  en: { loading: 'Loading image…', single: 'Session history', order: 'Session history (matched by return order)', file: 'Current file' },
}

function ImageView({ label, ...props }) {
  const { path, codexImageView } = props.block.meta
  const file = props.resolveFilePath(path)
  const disclosure = props.useDisclosure()
  const { getTriggerProps } = props.useContextMenu()
  const [preview, setPreview] = useState()
  useEffect(() => {
    setPreview(undefined)
    if (!disclosure.expanded) return
    const controller = new AbortController()
    const { signal } = controller
    readImageView(document.baseURI, file, codexImageView, signal).then(result => {
      if (!signal.aborted) setPreview(result)
    })
    return () => controller.abort()
  }, [disclosure.expanded, file, codexImageView])

  // 工具行和按需读取共享原生展开状态，过程组折叠时一起释放预览。
  return readFamilyRow({ ...props, useDisclosure: () => disclosure }, {
    image: {
      path: file,
      images: preview ? [{ attachment: preview.attachment }] : [],
      extraText: preview === null ? null : label(preview?.source ?? 'loading'),
    },
    renderSlot: props.renderSlot,
    loadImage: preview?.loadImage ?? props.loadImage,
  }, getTriggerProps)
}

/** 仅接管 Codex 已完成的查看图片记录，保留原生 read_image 附件和错误视图。 */
export function installImageViews(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  adaptSlot(ctx, 'tool.call.toolview', entry => entry.options.key === 'read_image', (inject, Native) => ({
    inject,
    component: props => props.phase === 'result' && !props.block.isError
      && props.block.meta?.codexImageView !== undefined && props.block.meta.path
      ? <ImageView {...props} label={label} /> : <Native {...props} />,
  }))
}
