import { useEffect, useId, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ReferenceChip, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import row from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.module.css'
import chat from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css'
import { codexSettingsItem } from './codex-settings.jsx'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.forkSource'
const labels = {
  zh: { title: '显示分叉来源', hint: '在会话顶部显示可点击的原会话标题。仅适用于保留分叉来源的会话。', from: '分叉自' },
  en: { title: 'Show fork source', hint: 'Link to the original conversation above the chat when the source is recorded.', from: 'Forked from' },
}

function Setting({ useEnabled, change, t }) {
  const id = useId()
  const checked = useEnabled(value => value)
  return <div className={row.row}>
    <div className={row.rowText}>
      <div className={row.title}>{t('title')}</div>
      <div id={id} className={row.desc}>{t('hint')}</div>
    </div>
    <Switch label={t('title')} checked={checked} describedBy={id} onChange={change} />
  </div>
}

// 沿用已带来源的展示 ID。Codex 归档目录可能尚未到达，只按需加载直接来源。
function ForkSource({ sessionId, useSession, useSessions, load, open, label }) {
  const id = useSession(session => session?.subagent ? undefined : session?.forkedFromId)
  const title = useSessions(list => id && id !== sessionId && list.byId[id]?.displayTitle)
  useEffect(() => {
    if (!load || !id || id === sessionId || title) return
    const owner = new AbortController()
    void load(id, owner.signal)?.catch(() => {})
    return () => owner.abort()
  }, [id, sessionId, title, load])
  if (!title) return null
  return <div className={chat.inheritedHistoryRow}>
    <span className={chat.inheritedHistoryLine} />
    <span className={chat.inheritedHistoryCaption}>
      <span className={chat.inheritedHistoryLabel}>{label('from')}</span>
      <ReferenceChip appearance="session" label={title} title={title} onActivate={() => open(id)} />
    </span>
    <span className={chat.inheritedHistoryLine} />
  </div>
}

/** 来源只影响导航，不修改子会话面包屑或记录第二份分叉关系。 */
export function installForkSource(ctx, load) {
  const enabled = createSnapshotStore(false, { persist: { name: 'dsh.codex.show-fork-source.v1' } })
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  ctx.slots.inject(codexSettingsItem, () => ctx.slots.register({
    name: codexSettingsItem, id: 'fork-source', order: -17, locale,
    inject: () => ({ hooks: { enabled }, change: value => enabled.set(value) }),
  }, Setting))
  ctx.inject(['uiWorkspace'], scope => {
    adaptSlot(scope, 'conversation.header', () => true, (inject, Native) => ({
      inject, component: function Header(props) {
        const show = useSyncExternalStore(enabled.subscribe, enabled.getSnapshot, enabled.getSnapshot)
        return <>
          <Native {...props} />
          {show && props.sessionId && <ForkSource {...props} load={load} label={label} open={id => scope.uiWorkspace.openSession(id)} />}
        </>
      },
    }), { optionalInject: true })
  })
}
