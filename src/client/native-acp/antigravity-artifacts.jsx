import { useState } from 'react'
import { Modal, QuotePreview, ReferenceChip, UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives'
import message from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css'
import confirmation from '@deepseek-ai/dsh-client-ui-primitives/src/client/RiskConfirmation.module.css'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { inlineAttachmentId } from '../native-chat/attachments.js'

const locale = 'acp.antigravityArtifacts'
const labels = {
  zh: { approved: '已批准 · {name}', one: '{name} · 1 条评论', many: '{name} · {count} 条评论', missing: '选区图不可用', close: '关闭' },
  en: { approved: 'Approved · {name}', one: '{name} · 1 comment', many: '{name} · {count} comments', missing: 'Selection image unavailable', close: 'Close' },
}
const userContent = 'conversation.chat.user.content'

function ArtifactGroup({ group, data, renderContent, t }) {
  const [open, setOpen] = useState(false)
  const { name, comments, approved } = group
  const title = approved ? t('approved', { name }) : name
  const count = comments.length
  const label = count ? t(count === 1 ? 'one' : 'many', { name: title, count }) : title
  return <>
    <UserMessageBubble>
      <ReferenceChip appearance="file" title={label} label={label} onActivate={count ? () => setOpen(true) : undefined} />
    </UserMessageBubble>
    <Modal className={confirmation.confirmation} contentClassName={confirmation.confirmationContent}
      open={open} title={label} closeLabel={t('close')} onClose={() => setOpen(false)}>
      {open && comments.map(({ text, selections }, index) => <section key={index} className={message.userRow}>
        {selections.map(({ text, image }, i) => {
          if (text !== undefined) return <QuotePreview key={i} text={text} />
          const id = inlineAttachmentId('acp:' + data.source.acpPosition, image)
          const attachment = data.content.find(block => block.attachment?.attachmentId === id)?.attachment
          return attachment
            ? <div key={i}>{renderContent('', [{ type: 'image', image: { attachment } }])}</div>
            : <span key={i} className={message.referenceSummary}>{t('missing')}</span>
        })}
        {text && <UserMessageBubble>{text}</UserMessageBubble>}
      </section>)}
    </Modal>
  </>
}

/** 只替换已确认的 agy 用户内容。外层消息仍用完整正文做复制和查找，截图沿用原生附件加载器。 */
export function installAntigravityArtifacts(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === 'user', (inject, Native) => ({
    inject,
    component(props) {
      const { data } = props.node
      const artifacts = data.source?.agyArtifacts
      if (!artifacts) return <Native {...props} />
      function render(name, input, ...args) {
        if (name !== userContent) return props.renderFactorySlot(name, input, ...args)
        const renderContent = (text, attachments = []) => props.renderFactorySlot(name, {
          ...input, content: { text, attachments, extraBlocks: [] },
        }, ...args)
        return <div className={message.userStack}>
          {artifacts.groups.map((group, index) => <ArtifactGroup key={index} group={group}
            data={data} renderContent={renderContent} t={t} />)}
          {artifacts.request && renderContent(artifacts.request)}
        </div>
      }
      return <Native {...props} renderFactorySlot={render} />
    },
  }), { optionalInject: true })
}
