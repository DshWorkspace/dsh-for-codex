import { lightboxLabels } from '@deepseek-ai/dsh-client-ui-attachment/src/client/labels.ts'
import { IconSparkleRegular, ImageLightbox, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import { ToolRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx'
import { toolFileInject } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/file-menu.ts'
import { GenericToolCard } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx'
import { readFamilyRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/read-family-row.tsx'
import { useCallback, useEffect, useState } from 'react'
import { readImageView } from '../native-chat/attachments.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.imageView'
const labels = {
  zh: { generated: '生成图片', loading: '正在加载图片…', single: '会话记录', order: '会话记录（按返回顺序匹配）', file: '当前文件',
    unavailable: '文件不存在，也无法从会话记录中读取图片。' },
  en: { generated: 'Generate image', loading: 'Loading image…', single: 'Session history', order: 'Session history (matched by return order)', file: 'Current file',
    unavailable: 'The file is missing and the image is unavailable in session history.' },
}

function ImageView({ label, generatedImage, ...props }) {
  const { path, codexImageView, codexImageGeneration } = props.block.meta
  const file = path && props.resolveFilePath(path)
  const disclosure = props.useDisclosure()
  const { getTriggerProps } = props.useContextMenu()
  const [preview, setPreview] = useState()
  const [showOriginal, setShowOriginal] = useState(false)
  const close = useCallback(() => setShowOriginal(false), [])
  // 从折叠行打开大图不改变展开状态。已有缩略图时沿用其 URL，避免重复读取。
  const needsPreview = disclosure.expanded || (showOriginal && !!(codexImageView || codexImageGeneration))
  useEffect(() => {
    setPreview(undefined)
    if (!needsPreview) return
    const controller = new AbortController()
    const { signal } = controller
    const generated = generatedImage?.(codexImageGeneration, props.callId)
    readImageView(document.baseURI, file, codexImageView, signal, generated).then(result => {
      if (!signal.aborted) setPreview(result)
    })
    return () => controller.abort()
  }, [needsPreview, file, codexImageView, generatedImage, codexImageGeneration, props.callId])

  const openFile = path => props.openFile(path, { onMissing: () => setShowOriginal(true) })
  const useDisclosure = () => disclosure
  const card = {
    image: {
      path: file ?? preview?.attachment.name ?? '',
      images: preview ? [{ attachment: preview.attachment }] : [],
      extraText: preview === null ? null : label(preview?.source ?? 'loading'),
    },
    renderSlot: props.renderSlot,
    loadImage: preview?.loadImage ?? props.loadImage,
  }
  let row
  if (props.toolName === 'read_image') {
    row = readFamilyRow({ ...props, openFile, useDisclosure }, card, getTriggerProps)
  } else if (preview === null) {
    row = <GenericToolCard {...props} useDisclosure={useDisclosure} />
  } else {
    // tool.call.images 由 read_image 独占。生成工具使用该插槽所用的同一 DSH 图库。
    row = <ToolRow {...card} variant="others" state="ok" toolName={props.toolName} t={props.t}
      icon={<IconSparkleRegular size={14} />} title={label('generated')} summary={file ?? props.toolName}
      filePath={file} onOpenFile={openFile} useDisclosure={useDisclosure} inspect={props.inspect}
      fileContextMenuProps={getTriggerProps(file && { kind: 'file', value: { sessionId: props.sessionId, path: file } })}
      renderSlot={(_, images) => props.renderFactorySlot('conversation.images.content', images)} />
  }
  if (!showOriginal) return row
  if (!needsPreview || preview === null) return <>{row}<Toast tone="error" text={label('unavailable')} onDone={close} /></>
  if (!preview) return row
  const { url, attachment: { name, mediaType } } = preview
  return <>{row}
    <ImageLightbox src={url} alt={name} labels={lightboxLabels(props.t)} onClose={close}
      contextMenuProps={getTriggerProps({ kind: 'image', value: { url, name, mediaType } })} />
  </>
}

/** 仅为已知来源的成功结果提供预览，保留原生附件、其他同名工具和错误视图。 */
export function installImageViews(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  ctx.inject(['sessions'], scope => {
    const files = toolFileInject(scope)
    scope.slots.inject('tool.call.toolview', () => scope.slots.register({
      name: 'tool.call.toolview', key: 'imageGeneration', locale: 'conversation',
      inject: id => ({ ...files(id), generatedImage: scope.sessions.binding(id)?.session.generatedImage }),
    }, props => props.phase === 'result' && !props.block.isError
      && (props.block.meta?.codexImageGeneration || props.block.meta?.acpImage)
      ? <ImageView {...props} label={label} /> : <GenericToolCard {...props} />))
  })
  adaptSlot(ctx, 'tool.call.toolview', entry => entry.options.key === 'read_image', (inject, Native) => ({
    inject,
    component: props => props.phase === 'result' && !props.block.isError
      && (props.block.meta?.codexImageView !== undefined || props.block.meta?.acpImage) && props.block.meta.path
      ? <ImageView {...props} label={label} /> : <Native {...props} />,
  }))
}
