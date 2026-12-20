import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { MessageImagesContent } from '@deepseek-ai/dsh-client-ui-attachment/src/client/MessageImages.tsx'
import { lightboxLabels } from '@deepseek-ai/dsh-client-ui-attachment/src/client/labels.ts'
import { ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives'
import { adaptSlot } from './slot-adapter.js'

function SubmissionPreview({ useSubmissionImage, close, t, useContextMenu }) {
  const image = useSubmissionImage(value => value)
  const { getTriggerProps } = useContextMenu()
  if (!image) return null
  const { url, name } = image
  return <ImageLightbox src={url} alt={name} labels={lightboxLabels(t)} onClose={close}
    contextMenuProps={getTriggerProps({ kind: 'image', value: { url, name } })} />
}

/** 历史接手时会卸载回显气泡，首发还会换会话。打开的大图由页面持有，缩略图仍交给 DSH。 */
export function installSubmissionPreview(ctx, ownsSession) {
  const preview = createSnapshotStore(null)
  function close() {
    const image = preview.getSnapshot()
    if (image?.owned) URL.revokeObjectURL(image.url)
    preview.set(null)
  }
  ctx.effect(() => close)

  async function open(url, name) {
    close()
    const image = { url, name }
    preview.set(image)
    if (!url.startsWith('blob:')) return
    // DSH 在历史图片就绪后撤销草稿 URL。只为正在查看的大图保留独立地址，供右键操作继续读取。
    try {
      const blob = await (await fetch(url)).blob()
      if (preview.getSnapshot() === image) preview.set({ url: URL.createObjectURL(blob), name, owned: true })
    } catch { /* 草稿已被释放时，保留浏览器已经显示的图片。 */ }
  }

  const t = ctx.locale.bind('conversation')
  ctx.inject(['fileDrag'], scope => adaptSlot(scope, 'conversation.chat.user.images', () => true, (inject, Native) => ({
    inject,
    component(props) {
      if (!props.images.some(image => image.preview) || !ownsSession(props.sessionId)) return <Native {...props} />
      const images = props.images.map(image => image.preview ? { preview: { ...image.preview, onOpen: open } } : image)
      return <MessageImagesContent {...props} images={images} fileDrag={scope.fileDrag.actions} t={t} />
    },
  }), { optionalInject: true }))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'codex-submission-image', locale: 'conversation',
    inject: () => ({ hooks: { submissionImage: preview }, close }),
  }, SubmissionPreview))
}
