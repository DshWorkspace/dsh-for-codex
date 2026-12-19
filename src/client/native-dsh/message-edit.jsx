import message from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css'
import actionStyles from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageIconActions.module.css'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, IconEditOutlineRegular, IconGoalOutlineRegular, InlineEditor, Modal, Tooltip, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { writeThreadAction } from '../api.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.message.edit'
const chatNode = 'conversation.chat.node'
const historyContent = 'conversation.chat.user.content'
const overlay = 'shell.overlay'
const labels = {
  zh: { edit: '编辑消息', cancel: '取消', send: '发送',
    warning: '发送会替换这一轮及之后的对话记录。', unarchiveWarning: '发送会取消归档，并替换这一轮及之后的对话记录。',
    unarchiveAndSend: '取消归档并发送',
    failed: '无法提交编辑', copy: '复制修改后的消息', copied: '已复制', close: '关闭', sentAsGoal: '作为目标发送' },
  en: { edit: 'Edit message', cancel: 'Cancel', send: 'Send',
    warning: 'Sending replaces this turn and all later conversation history.',
    unarchiveWarning: 'Sending unarchives this session and replaces this turn and all later conversation history.',
    unarchiveAndSend: 'Unarchive and send',
    failed: 'Could not submit edit', copy: 'Copy revised message', copied: 'Copied', close: 'Close', sentAsGoal: 'Sent as goal' },
}

function EditableUserMessage({ Native, session, threadId, reportFailure, tEdit, ...props }) {
  const { node, renderFactorySlot } = props
  const { archived, canAcceptDirectInput, historyMode, live, subagent, running, openState, pendingSubmissions } =
    useSyncExternalStore(session.subscribe, session.getSnapshot)
  const pending = pendingSubmissions.find(item => item.editKey === node.key)
  const source = node.kind === 'user' && !subagent && (historyMode === 'paginated' || session.rewindHistory)
    ? session.editableInput(node.location.turn?.turn, node.data.seq) : undefined
  const editable = session.rewindHistory ? !running && openState === 'open' : ['idle', 'notLoaded'].includes(live.status?.type) && canAcceptDirectInput !== false
  const anchor = useRef(null)
  const headAtEdit = useRef(null)
  const [chrome, setChrome] = useState(null)
  const [draft, setDraft] = useState(null)
  const editing = draft !== null || Boolean(pending)
  const t = tEdit
  const goalMessage = node.data.source?.codexGoal === true
  const hasActions = Boolean(source || goalMessage)

  useLayoutEffect(() => {
    // 用户消息没有动作 Slot。目标标记和编辑入口进入原生复制按钮所在的行。
    const row = anchor.current?.closest('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')
    setChrome(row?.querySelector('[data-clock="start"]') ?? null)
  }, [hasActions])

  useLayoutEffect(() => {
    if (!chrome || !editing) return
    // 编辑区有自己的操作栏，原生复制行仍指向旧正文，重发期间也要隐藏。
    const display = chrome.style.display
    chrome.style.display = 'none'
    return () => { chrome.style.display = display }
  }, [chrome, editing])

  function cancel() {
    setDraft(null)
  }

  const canSend = source && editable && !pending && (draft?.trim() || source.hasAttachments)
  async function send() {
    if (!canSend) return
    const { beforeTurnId, itemId } = source
    const modelDraft = session.modelDraft?.getSnapshot()
    const permissionDraft = session.permissionDraft?.getSnapshot()
    const before = permissionDraft && session.projections.faceOf('permissions').getSnapshot()
    let observed = false
    const { requestId, abandon, confirm } = session.beginSubmission({ edit: node, text: draft, onAccept: () => { observed = true } })
    setDraft(null)
    try {
      if (session.rewindHistory) {
        await session.rewindHistory(headAtEdit.current, draft, requestId)
        return
      }
      const result = await writeThreadAction({ threadId, action: 'edit', beforeTurnId, itemId, text: draft, headTurnId: headAtEdit.current,
        clientUserMessageId: requestId, modelDraft, permissionDraft, ...(archived && { unarchive: true }) })
      session.acceptSubmittedSettings(modelDraft, permissionDraft, before, result)
      confirm(result)
    } catch (failure) {
      // 历史可能早于 HTTP 回执接手，此时断线也不能恢复成可再次发送的草稿。
      if (observed) return
      abandon()
      setDraft(draft)
      // 回退后原消息可能已移出视图。把草稿交给页面弹窗，供复制或核对发送结果。
      reportFailure({ text: draft, message: failure.message })
    }
  }

  function renderContent(name, input, ...args) {
    if (name !== historyContent) return renderFactorySlot(name, input, ...args)
    if (!editing || (!pending && !source)) {
      if (!goalMessage) return renderFactorySlot(name, input, ...args)
      // 原生 ui-goal 只高亮已确认执行的范围。目标正文里的其他 /goal 保持原样。
      const start = input.content.text.search(/\S/u)
      const facts = { ...input.facts, commands: [{ start, end: start + 5, name: 'goal' }] }
      return renderFactorySlot(name, { ...input, facts }, ...args)
    }
    const preview = renderFactorySlot(name, {
      ...input, content: { ...input.content, text: pending?.text ?? '', extraBlocks: [] },
    }, ...args)
    if (pending) return preview
    return <>
      {preview}
      <div className={message.userRow} data-codex-unsaved-edit>
        <InlineEditor label={t('edit')} value={draft} onChange={setDraft}
          onSave={send} onCancel={cancel} />
        <div className={message.attachmentRow}>
          <small className={message.referenceSummary}>{t(archived ? 'unarchiveWarning' : 'warning')}</small>
          <div className={message.attachmentRow}>
            <Button size="sm" variant="ghost" onClick={cancel}>{t('cancel')}</Button>
            <Button size="sm" variant="primary" disabled={!canSend} onClick={send}>{t(archived ? 'unarchiveAndSend' : 'send')}</Button>
          </div>
        </div>
      </div>
    </>
  }

  return <>
    {hasActions && <span ref={anchor} hidden data-codex-pending-edit={pending ? '' : undefined} />}
    <Native {...props} renderFactorySlot={renderContent} />
    {chrome && !editing && createPortal(<>
      {goalMessage && <Tooltip label={t('sentAsGoal')} side="bottom">
        <span role="img" aria-label={t('sentAsGoal')} className={actionStyles.endInfo}><IconGoalOutlineRegular size={15} aria-hidden /></span>
      </Tooltip>}
      {source && <Tooltip label={t('edit')} side="bottom">
        <button type="button" className={actionStyles.action} aria-label={t('edit')} disabled={!editable}
          onClick={() => { headAtEdit.current = session.rewindHistory ? source.beforeTurnId : source.headTurnId; setDraft(source.text) }}><IconEditOutlineRegular /></button>
      </Tooltip>}
    </>, chrome)}
  </>
}

function EditFailure({ useEditFailure, close, t }) {
  const draft = useEditFailure(value => value)
  const [copied, setCopied] = useState(null)
  async function copy() {
    if (await writeClipboard(draft.text)) setCopied(draft)
  }
  return draft && <Modal open title={t('failed')} tone="warning" closeLabel={t('close')} onClose={close}
    description={draft.message} footer={<>
      <Button variant="outline" onClick={close}>{t('close')}</Button>
      <Button onClick={copy}>{t(copied === draft ? 'copied' : 'copy')}</Button>
    </>} />
}

/** 在用户消息渲染入口增加就地编辑，正常阅读继续走 DSH 的气泡和内容 Factory。 */
export function installMessageEdit(ctx, nativeThreadId = id => id) {
  const failure = createSnapshotStore(null)
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  ctx.inject(['sessions'], scope => {
    // 回退前在原位置显示改稿。原行移除后由 DSH 的待确认气泡接手，避免在末尾重复追加。
    adaptSlot(scope, 'conversation.chat.flow', () => true, (inject, Native) => ({
      inject,
      component({ pendingInputs, ...props }) {
        const visible = pendingInputs.some(item => item.editKey)
          ? pendingInputs.filter(item => !item.editKey || !props.entries.some(entry => entry.key === item.editKey))
          : pendingInputs
        return <Native {...props} pendingInputs={visible} />
      },
    }))
    for (const kind of ['user', 'steering']) scope.effect(() => {
      let native
      let restore
      function sync() {
        const entry = scope.slots.entries(chatNode).find(entry => entry.options.key === kind)
        if (entry === native) return
        restore?.()
        native = entry
        restore = undefined
        if (!entry?.component) return
        const Component = entry.component
        const inject = entry.inject
        const editBinding = (id, ...args) => {
          const native = inject?.(id, ...args) ?? {}
          const editThreadId = nativeThreadId(id)
          const editSession = scope.sessions.binding(id)?.session
          return editThreadId === undefined && !editSession?.rewindHistory ? native
            : { ...native, editSession, editThreadId }
        }
        function UserMessage({ editSession: session, editThreadId: threadId, ...props }) {
          if (!session || (kind === 'steering' && !props.node.data.source?.codexGoal)) return <Component {...props} />
          return <EditableUserMessage {...props} Native={Component} session={session} threadId={threadId} tEdit={t}
            reportFailure={draft => failure.set(draft)} />
        }
        entry.component = UserMessage
        entry.inject = editBinding
        restore = () => {
          if (entry.component === UserMessage) entry.component = Component
          if (entry.inject === editBinding) entry.inject = inject
        }
      }
      const unsubscribe = scope.on('slots/changed', name => { if (name === chatNode) sync() })
      sync()
      return () => { unsubscribe(); restore?.() }
    })
  })
  ctx.slots.inject(overlay, () => ctx.slots.register({
    name: overlay, id: 'codex-edit-failure', locale,
    inject: () => ({ hooks: { editFailure: failure }, close: () => failure.set(null) }),
  }, EditFailure))
}
