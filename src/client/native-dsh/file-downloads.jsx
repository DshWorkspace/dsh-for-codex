import message from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css'
import { adaptFactory } from './slot-adapter.js'

const locale = 'codex.file.download'
const labels = { zh: { download: '下载 {name}' }, en: { download: 'Download {name}' } }
const userContent = 'conversation.chat.user.content'

/** 原生附件卡下的下载操作沿用已保存消息或队列项的同源地址。 */
export function FileDownloads({ files, label }) {
  const linked = files.filter(file => file?.downloadUrl)
  if (!linked.length) return null
  return <div className={`${message.attachmentRow} ${message.referenceSummary}`}>
    {linked.map((file, index) => <a key={file.downloadUrl + ':' + index}
      href={new URL(file.downloadUrl, document.baseURI).href} download={file.name}>{label(file.name)}</a>)}
  </div>
}

/** 原生用户消息内容 Factory 同时处理首条输入和插话。 */
export function installFileDownloads(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  adaptFactory(ctx, userContent, Native => function DownloadableContent(props) {
    const files = props.content.attachments.filter(part => part.type === 'file').map(part => part.file)
    return <><Native {...props} /><FileDownloads files={files} label={name => t('download', { name })} /></>
  })
}
