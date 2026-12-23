import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { WEB_BROWSER_SANDBOX } from '@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/view/IframePresentation.ts'
import browser from '@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/view/Browser.module.css'
import conversation from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { SourceMark } from '../native-dsh/source-brand.jsx'
import { createAntigravityDrafts } from './antigravity-extension/drafts.js'
import { draftLabels, DraftReview } from './antigravity-extension/review.jsx'
import { openAntigravityFrame } from './antigravity-bridge.js'

const locale = 'acp.antigravity.web'
const labels = {
  zh: { ...draftLabels.zh, loading: '正在打开 Antigravity…', retry: '重新连接', occupied: '此会话正在其他入口使用，当前仅供查看。',
    failed: '无法连接 Antigravity Web UI。请核对本机登录和 agy 版本，或在 ACP Agents 中切回 ACP。' },
  en: { ...draftLabels.en, loading: 'Opening Antigravity…', retry: 'Reconnect', occupied: 'Another client owns this conversation. Read-only.',
    failed: 'Cannot reach Antigravity Web UI. Check sign-in and the local agy version, or switch to ACP in ACP Agents.' },
}
const WebDrafts = createContext(null)
const Reconnect = createContext(null)

function HubFrame({ scope, visit, t, busy }) {
  const frame = useRef(null)
  const [status, setStatus] = useState()
  const loading = status?.visit !== visit
  const error = loading ? undefined : status.error
  const [attempt, retry] = useState(0)
  const { sessions } = visit.source
  useEffect(() => visit.source.web.observeInputs(visit.raw, visit.drafts.history), [visit, visit.raw])
  const row = useSyncExternalStore(sessions.list.subscribe, () => sessions.list.getSnapshot().byId[visit.raw])
  useEffect(() => {
    // 官方视图可能先结束渲染，稍后才收到标题和最后活动时间。同一轮的新时间仍属于已读。
    if (loading || error || !row || row.blank || row.running) return
    const id = requestAnimationFrame(() => {
      if (scope.uiWorkspace.selection.getSnapshot().sessionId !== visit.id
        || document.visibilityState !== 'visible' || !document.hasFocus()) return
      const read = sessions.receipts.getSnapshot()[row.id]
      if (read !== null && read !== row.updatedAt) sessions.mark(row.id, false)
    })
    return () => cancelAnimationFrame(id)
  }, [row, loading, error, sessions, scope, visit])
  useEffect(() => {
    const { source } = visit
    const owner = new AbortController()
    const navigation = scope.uiWorkspace
    const selected = () => !owner.signal.aborted && navigation.selection.getSnapshot().sessionId === visit.id
    const timer = setTimeout(() => failed(), 60000)
    function failed(message) {
      if (!selected()) return
      owner.abort()
      visit.drafts.disconnect(true)
      setStatus({ visit, error: message || t('failed') })
    }
    function select(id) {
      if (!selected()) return
      visit.id = source.sessionId(id)
      navigation.openSession(visit.id)
    }
    const theme = scope.get('theme')?.getTheme().active.colorScheme ?? 'light'
    const sidebar = scope.get('sidebarRight')
    const callbacks = {
      failed, drafts: visit.drafts,
      openFile: sidebar && ((path, line) => {
        if (!selected() || sidebar.mounted.getSnapshot() !== visit.id) return
        sidebar.openResource(sessionFileAddress(visit.id, path), line ? { params: { line } } : undefined)
      }),
      occupied() {
        if (selected()) busy(visit.id)
      },
      ready() {
        if (!selected()) return
        clearTimeout(timer)
        setStatus({ visit })
      },
      adopt(info) {
        if (!selected()) return
        source.web.adopt(visit.raw, info, select)
        visit.raw = info.sessionId
      },
      async draft() {
        if (!selected()) return
        const id = await source.sessions.create({ cwd: visit.info.cwd })
        // 新草稿独立取得视图，让原会话即使尚未首发也能交还给其他入口。
        if (selected()) navigation.openSession(source.sessionId(id))
      },
      changed(rows) {
        if (selected()) source.web.changed(rows)
      },
    }
    void openAntigravityFrame(frame.current, source, source.web.info(visit.raw) ?? visit.info, theme, callbacks, owner.signal)
      .catch(() => failed())
    return () => { clearTimeout(timer); owner.abort() }
  }, [visit, attempt])

  return <div className={browser.content}>
    {!error && <iframe ref={frame} aria-label="Antigravity" inert={loading} hidden={loading}
      className={loading ? undefined : browser.frame} sandbox={WEB_BROWSER_SANDBOX} referrerPolicy="no-referrer" />}
    {(error || loading) && <div role={error ? 'alert' : 'status'} className={browser.restore}>
      <span className={browser.restoreLabel} aria-hidden={loading}>
        {loading ? <SourceMark source={visit.source} size={56} /> : 'Antigravity'}
      </span>
      <p className={browser.restoreTitle}>{error ?? t('loading')}</p>
      {error && <Button variant="outline" onClick={() => {
        setStatus(undefined)
        retry(value => value + 1)
      }}>{t('retry')}</Button>}
    </div>}
  </div>
}

// 会话作用域在草稿变成正式会话时会重建。把 iframe 留在同一主面板，让 DSH 单独换标题栏。
function Main({ scope, combined, t, children }) {
  const selection = scope.uiWorkspace.selection
  const { sessionId } = useSyncExternalStore(selection.subscribe, selection.getSnapshot)
  const target = sessionId && combined.sessions.acpSession(sessionId)
  const source = target?.source
  const info = source?.web && source.web.info(target.raw)
  const active = info && !info.parentId
  const [blocked, setBlocked] = useState()
  const [visit, setVisit] = useState()
  if (visit?.id !== (active ? sessionId : undefined)) {
    setBlocked(undefined)
    setVisit(active ? { id: sessionId, raw: target.raw, source, info,
      drafts: createAntigravityDrafts(source.id, info) } : undefined)
    return null
  }
  if (!visit) return children
  if (blocked) return <Reconnect.Provider value={() => setBlocked(undefined)}>
    <ReadOnly scope={scope} id={blocked} reason={t('occupied')} />
    {children}
  </Reconnect.Provider>
  return <div className={conversation.root} data-antigravity-session={sessionId}>
    <WebDrafts.Provider value={visit.drafts}>{children}</WebDrafts.Provider>
    <HubFrame key={source.id} {...{ scope, visit, t }} busy={setBlocked} />
  </div>
}

function ReadOnly({ scope, id, reason }) {
  useEffect(() => {
    const blocks = scope.conversation.blocks
    const block = { reason }
    blocks.set(id, block)
    return () => {
      if (blocks.storeFor(id).getSnapshot() === block) blocks.set(id, undefined)
    }
  }, [scope, id, reason])
  return null
}

/** 聚合页与独立页共用 DSH 的导航、标题和只读历史。只有本机选中的 agy 根会话挂载官方页面。 */
export function installAntigravityWeb(ctx, combined, agents) {
  if (!agents.some(source => source.web || source.connection === 'web-ui')) return
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  ctx.inject(['uiWorkspace', 'conversation'], scope => {
    adaptSlot(scope, 'main.conversation', () => true, (inject, Native) => ({
      inject, component: function Conversation(props) {
        const header = useContext(WebDrafts)
        const held = props.useSessions(list => list.byId[props.sessionId]?.hubActive)
        if (header) return props.renderSlot('conversation.header', {})
        return <>
          {held && <ReadOnly scope={scope} id={props.sessionId} reason={t('occupied')} />}
          <Native {...props} />
        </>
      },
    }), { optionalInject: true })
    if (!agents.some(source => source.web)) return
    // 首发前 DSH 会隐藏标题栏的 utilities，只有角落插槽在空白会话仍然挂载。
    adaptSlot(scope, 'conversation.session.header.corner', () => true, (inject, Native) => ({
      inject, component: function DraftCorner(props) {
        const drafts = useContext(WebDrafts)
        return <>
          {drafts && <DraftReview drafts={drafts} t={t} />}
          <Native {...props} />
        </>
      },
    }), { optionalInject: true })
    const right = 'conversation.input.right'
    scope.slots.inject(right, () => scope.slots.register({
      name: right, id: 'antigravity-reconnect', locale,
    }, function ReconnectButton({ t }) {
      const retry = useContext(Reconnect)
      return retry && <Button size="sm" variant="outline" onClick={retry}>{t('retry')}</Button>
    }))
    adaptSlot(scope, 'main', entry => entry.options.key === 'conversation', (inject, Native) => ({
      inject, component: props => <Main {...{ scope, combined, t }}><Native {...props} /></Main>,
    }), { optionalInject: true })
  })
}
