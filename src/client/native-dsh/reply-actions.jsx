import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.module.css'
import { cloneElement, memo, useId, useSyncExternalStore } from 'react'
import { codexSettingsItem } from './codex-settings.jsx'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.reply-actions'
const labels = {
  zh: { title: '始终显示回复操作栏', description: '在 Codex 和接入的其他 Agent 回复下方常驻显示操作按钮、时间和统计信息。' },
  en: { title: 'Always show reply actions', description: 'Keep actions, timestamps and statistics visible below replies from Codex and other connected agents.' },
}

function ReplyActionsSetting({ useAlwaysShow, setAlwaysShow, t }) {
  const id = useId()
  const checked = useAlwaysShow(value => value)
  return <div className={css.row}>
    <div className={css.rowText}>
      <div className={css.title}>{t('title')}</div>
      <div className={css.desc} id={id}>{t('description')}</div>
    </div>
    <Switch checked={checked} label={t('title')} describedBy={id} onChange={setAlwaysShow} />
  </div>
}

const CodexTurnTail = memo(function CodexTurnTail({ render, alwaysShow, ...props }) {
  const enabled = useSyncExternalStore(alwaysShow.subscribe, alwaysShow.getSnapshot, alwaysShow.getSnapshot)
  const tail = render(props)
  // 只切换原生显隐标记，保留操作行及其子组件的身份和展开状态。
  return enabled && tail?.props['data-actions-reveal'] === 'hover'
    ? cloneElement(tail, { 'data-actions-reveal': 'always' })
    : tail
})

/** 在统计、分支等轮尾适配之前接入原生组件，保留其对最后一条回复和无操作行轮次的判断。 */
export function installReplyActions(ctx, ownsSession) {
  const alwaysShow = createSnapshotStore(false, { persist: { name: 'dsh.codex.always-show-reply-actions.v1' } })
  ctx.effect(() => ctx.locale.register(locale, labels))
  ctx.slots.inject(codexSettingsItem, () => ctx.slots.register({
    name: codexSettingsItem, id: 'codex-reply-actions', order: -18, locale,
    inject: () => ({ hooks: { alwaysShow }, setAlwaysShow: value => alwaysShow.set(value) }),
  }, ReplyActionsSetting))
  adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === 'turn-tail', (inject, Native) => ({
    inject,
    component: props => ownsSession(props.sessionId) && typeof Native.type === 'function'
      ? <CodexTurnTail render={Native.type} alwaysShow={alwaysShow} {...props} />
      : <Native {...props} />,
  }))
}
