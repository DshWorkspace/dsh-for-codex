import { useState, useSyncExternalStore } from 'react'
import { Button, Modal, UserMessageBubble, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives'
import confirmation from '@deepseek-ai/dsh-client-ui-primitives/src/client/RiskConfirmation.module.css'

export const draftLabels = {
  zh: {
    drafts: '核对草稿', warning: '草稿保存异常', uncertain: '无法确认以下文本是否已送达，请先核对会话记录。',
    other: '有未恢复的草稿。请先清空当前输入框，或复制需要的文字。',
    unavailable: '无法连接 Antigravity 输入框，暂时不能自动保存或恢复草稿。',
    conflict: '未能恢复，请核对当前输入框。原文仍可复制。',
    storage: '无法保存到浏览器，刷新或离开可能丢失输入。',
    copy: '复制', copied: '已复制', restore: '恢复', discard: '丢弃', close: '关闭',
  },
  en: {
    drafts: 'Review drafts', warning: 'Draft saving unavailable', uncertain: 'Delivery is unconfirmed. Check the conversation before resending.',
    other: 'A draft could not be restored. Clear the input first or copy the text you need.',
    unavailable: 'Antigravity input is unavailable. Draft saving and recovery are paused.',
    conflict: 'Could not restore. Check the current input or copy the text below.',
    storage: 'Cannot save to this browser. Leaving or reloading may lose your input.',
    copy: 'Copy', copied: 'Copied', restore: 'Restore', discard: 'Discard', close: 'Close',
  },
}

function DraftItem({ row, drafts, ready, restoring, t }) {
  const { copied, onCopy } = useClipboardCopy(row.text)
  return <section>
    <p>{t(row.pending ? 'uncertain' : 'other')}</p>
    <UserMessageBubble>{row.text}</UserMessageBubble>
    <Button size="sm" variant="outline" onClick={onCopy}>{t(copied ? 'copied' : 'copy')}</Button>
    <Button size="sm" variant="outline" disabled={!ready || restoring} onClick={() => drafts.request(row)}>{t('restore')}</Button>
    <Button size="sm" variant="ghost" disabled={restoring} onClick={() => drafts.discard(row)}>{t('discard')}</Button>
  </section>
}

/** 只在需要用户处理时占用标题栏，连接失败时仍能从 DSH 复制原文。 */
export function DraftReview({ drafts, t }) {
  const state = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot)
  if (!state.review.length && !state.failed && !state.unavailable) return null
  return <ReviewButton drafts={drafts} t={t} {...state} />
}

function ReviewButton({ drafts, review, unavailable, failed, conflict, ready, restoring, t }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>{t(review.length ? 'drafts' : 'warning')}</Button>
    <Modal className={confirmation.confirmation} contentClassName={confirmation.confirmationContent}
      open={open} title={t('drafts')} closeLabel={t('close')} onClose={() => setOpen(false)}>
      {unavailable && <p role="alert">{t('unavailable')}</p>}
      {conflict && <p role="alert">{t('conflict')}</p>}
      {failed && <p role="alert">{t('storage')}</p>}
      {review.map(row => <DraftItem key={row.id} row={row} drafts={drafts} t={t} ready={ready} restoring={Boolean(restoring)} />)}
    </Modal>
  </>
}
