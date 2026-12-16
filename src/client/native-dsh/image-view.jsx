import { lightboxLabels } from '@deepseek-ai/dsh-client-ui-attachment/src/client/labels.ts'
import { ImageLightbox, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import { readFamilyRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/read-family-row.tsx'
import { useCallback, useEffect, useState } from 'react'
import { readImageView } from '../native-chat/attachments.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.imageView'
const labels = {
  zh: { loading: '正在加载图片…', single: '会话记录', order: '会话记录（按返回顺序匹配）', file: '当前文件',
    unavailable: '文件不存在，也无法从会话记录中读取图片。' },
  en: { loading: 'Loading image…', single: 'Session history', order: 'Session history (matched by return order)', file: 'Current file',
    unavailable: 'The file is missing and the image is unavailable in session history.' },
}

function ImageView({ label, ...props }) {
  const { path, codexImageView } = props.block.meta
  const file = props.resolveFilePath(path)
  const disclosure = props.useDisclosure()
  const { getTriggerProps } = props.useContextMenu()
  const [preview, setPreview] = useState()
  const [showOriginal, setShowOriginal] = useState(false)
  const close = useCallback(() => setShowOriginal(false), [])
  // 从折叠行打开大图不改变展开状态。已有缩略图时沿用其 URL，避免重复读取。
  const needsPreview = disclosure.expanded || (showOriginal && !!codexImageView)
  useEffect(() => {
    setPreview(undefined)
    if (!needsPreview) return
    const controller = new AbortController()
    const { signal } = controller
    readImageView(document.baseURI, file, codexImageView, signal).then(result => {
      if (!signal.aborted) setPreview(result)
    })
    return () => controller.abort()
  }, [needsPreview, file, codexImageView])

  const openFile = path => props.openFile(path, { onMissing: () => setShowOriginal(true) })
  const row = readFamilyRow({ ...props, openFile, useDisclosure: () => disclosure }, {
    image: {
      path: file,
      images: preview ? [{ attachment: preview.attachment }] : [],
      extraText: preview === null ? null : label(preview?.source ?? 'loading'),
    },
    renderSlot: props.renderSlot,
    loadImage: preview?.loadImage ?? props.loadImage,
  }, getTriggerProps)
  if (!showOriginal) return row
  if (!needsPreview || preview === null) return <>{row}<Toast tone="error" text={label('unavailable')} onDone={close} /></>
  if (!preview) return row
  const { url, attachment: { name, mediaType } } = preview
  return <>{row}
    <ImageLightbox src={url} alt={name} labels={lightboxLabels(props.t)} onClose={close}
      contextMenuProps={getTriggerProps({ kind: 'image', value: { url, name, mediaType } })} />
  </>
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
