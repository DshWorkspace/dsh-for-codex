import { createElement } from 'react'
import { FeedbackDialogController } from '@deepseek-ai/dsh-client-ui-message-feedback/src/client/dialog.ts'
import { FeedbackDialog } from '@deepseek-ai/dsh-client-ui-message-feedback/src/client/FeedbackDialog.tsx'
import { MessageFeedbackActions } from '@deepseek-ai/dsh-client-ui-message-feedback/src/client/MessageFeedbackActions.tsx'
import { zh, en } from '@deepseek-ai/dsh-client-ui-message-feedback/src/client/locales.ts'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { replaceMethod } from '../native-dsh/replace-method.js'

const locale = 'acp.grokFeedback'
const labels = {
  zh: { ...zh, 'dialog.title': '向 Grok 反馈', 'dialog.hint': '输入反馈，请勿填写凭据或其他敏感信息。',
    submit: '发送给 Grok', submitting: '正在发送…', close: '关闭',
    confirm: '确认向 Grok 发送会话 ID、所填反馈和分类，以及所选评分及轮号（如有）？Grok 可能在本地保存，并向 xAI 附送模型、工作目录、用量、工具统计、已配置的姓名、邮箱和用户元数据。DSH 不上传对话日志或附件。',
    'toast.recorded': 'Grok 已确认提交反馈。', local: 'Grok 仅在本地保存了反馈。',
    'error.generic': 'Grok 未确认提交反馈，请核对内容及原生记录。' },
  en: { ...en, 'dialog.title': 'Feedback for Grok', 'dialog.hint': 'Enter feedback. Do not include credentials or sensitive information.',
    submit: 'Send to Grok', submitting: 'Sending…', close: 'Close',
    confirm: 'Send the session ID, your comments, category and any rating and turn number to Grok? Grok may save it locally and include the model, working directory, usage, tool statistics, configured name, email and user metadata when forwarding to xAI. DSH does not upload the transcript or attachments.',
    'toast.recorded': 'Grok confirmed submission.', local: 'Grok saved the feedback locally only.',
    'error.generic': 'Grok did not confirm submission. Check your feedback and local records.' },
}
const dialogs = new WeakMap()
const empty = new Map()

function dialogFor(session) {
  let dialog = dialogs.get(session)
  if (!dialog) {
    dialog = new FeedbackDialogController(async (target, entry) => {
      try {
        const result = await session.manage({ operation: 'feedback', confirmed: true, ...entry,
          ...(target.kind === 'message' && { target: target.anchor, rating: target.rating }) })
        dialog.local = result.outcome === 'local'
        return { ok: true }
      } catch {
        return { ok: false, error: { code: 'unconfirmed' } }
      }
    })
    dialogs.set(session, dialog)
  }
  return dialog
}

/** /feedback 带参数时也仅填充草稿。必须在 DSH 原生弹窗中提交并确认。 */
export function openGrokFeedback(session, text = '') {
  const dialog = dialogFor(session)
  if (dialog.state.getSnapshot().submitting) return { ok: false, error: { message: 'Grok 反馈正在提交。' } }
  dialog.open({ kind: 'session' })
  if (text) dialog.edit({ text })
  return { ok: true }
}

function Dialog({ grokDialog: dialog, t, useSession, ...props }) {
  const grok = useSession(state => state.acpManagement?.grok)
  if (!grok || !dialog) return null
  return createElement(FeedbackDialog, {
    ...props, t: key => t(key === 'toast.recorded' && dialog.local ? 'local' : key),
    edit: draft => dialog.edit(draft), dismiss: () => dialog.dismiss(),
    dismissFailure: () => dialog.dismissFailure(), dismissToast: seq => dialog.dismissToast(seq),
    submit: () => {
      if (window.confirm(t('confirm'))) return dialog.submitDraft()
    },
  })
}

function Ratings({ grokSession: session, messageId, useSession, ...props }) {
  const grok = useSession(state => state.acpManagement?.grok)
  if (!grok || !session) return null
  const anchor = session.finishedTurnOfReply?.(messageId)
  if (anchor?.anchor?.targetPromptIndex == null) return null
  // Grok 只接收评分，不支持读取和撤销。保持按钮未选中，不伪造本地评分状态。
  return createElement(MessageFeedbackActions, {
    ...props, messageId, ensure: async () => ({ ok: true }), current: () => undefined,
    useFeedback: select => select({ items: empty, status: 'ready' }),
    openDialog: (id, rating) => dialogFor(session).open({ kind: 'message', messageId: id, rating, anchor }),
  })
}

/** 独立页直接复用 DSH 的弹窗和评分控件，共存页拦截同一来源原有的反馈入口。 */
export function installGrokFeedback(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const active = (scope, id) => ownsSession(id) ? scope.sessions.binding(id)?.session : undefined
  // 极简 Profile 不装配 DSH 反馈插件，补齐原生菜单和裸命令的打开动作。
  if (globalThis.__DSH_CODEX_WEB_MODE__?.standalone) ctx.inject(['sessions', 'commandUi'], scope => {
    if (scope.get('feedbackUi')) return
    scope.effect(() => scope.commandUi.decorate({
      name: 'feedback',
      available: ({ sessionId }) => Boolean(active(scope, sessionId)?.getSnapshot().acpManagement?.grok),
      ui: { kind: 'action', run: ({ sessionId }) => openGrokFeedback(active(scope, sessionId)) },
    }))
  })
  ctx.inject(['sessions', 'feedbackUi'], scope => scope.effect(() => {
    const original = scope.feedbackUi.openSession
    return replaceMethod(scope.feedbackUi, 'openSession', function (id) {
      const session = active(scope, id)
      if (session && session.getSnapshot().acpManagement?.grok) return openGrokFeedback(session)
      return original.call(this, id)
    })
  }))
  ctx.inject(['sessions'], scope => {
    const actions = 'conversation.chat.assistant-actions'
    const overlay = 'conversation.input.overlay'
    adaptSlot(scope, actions, entry => entry.options.id === 'feedback', (inject, Native) => ({
      inject: (id, ...args) => ownsSession(id) ? { skipNative: true } : inject(id, ...args),
      component: ({ skipNative, ...props }) => skipNative ? null : createElement(Native, props),
    }))
    scope.slots.inject(actions, () => scope.slots.register({ name: actions, id: 'acp-feedback', order: 10, locale,
      inject: id => ({ grokSession: active(scope, id) }),
    }, Ratings))
    scope.slots.inject(overlay, () => scope.slots.register({ name: overlay, id: 'acp-feedback-dialog', order: 2, locale,
      inject: id => {
        const session = active(scope, id)
        if (!session) return {}
        const grokDialog = dialogFor(session)
        return { grokDialog, hooks: { dialog: grokDialog.state } }
      },
    }, Dialog))
  })
}
