import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { WEB_BROWSER_SANDBOX } from '@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/view/IframePresentation.ts'
import browser from '@deepseek-ai/dsh-client-ui-sidebar-browser/src/client/view/Browser.module.css'
import conversation from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import input from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/InputBar.module.css'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { SourceMark } from '../native-dsh/source-brand.jsx'
import { createAntigravityDrafts } from './antigravity-extension/drafts.js'
import { draftLabels, DraftReview } from './antigravity-extension/review.jsx'
import { usageLabels, WebUsage } from './antigravity-extension/usage.jsx'
import { disposeAntigravityFrame, openAntigravityFrame, parkAntigravityFrame } from './antigravity-bridge.js'

const locale = 'acp.antigravity.web'
const labels = {
  zh: { ...draftLabels.zh, ...usageLabels.zh, loading: '正在打开 Antigravity…', retry: '重新连接', occupied: '此会话正在其他入口使用，当前仅供查看。',
    failed: '无法连接 Antigravity Web UI。请核对本机登录和 agy 版本，或在 ACP Agents 中切回 ACP。' },
  en: { ...draftLabels.en, ...usageLabels.en, loading: 'Opening Antigravity…', retry: 'Reconnect', occupied: 'Another client owns this conversation. Read-only.',
    failed: 'Cannot reach Antigravity Web UI. Check sign-in and the local agy version, or switch to ACP in ACP Agents.' },
}
const WebVisit = createContext(null)
const Reconnect = createContext(null)
const opening = new WeakMap()

/** DSH 的原生历史可能先于 iframe 载入。保留这次已读意图，切走时随访问一起丢弃。 */
export function deferAntigravityRead(binding) {
  const visit = opening.get(binding)
  if (!visit) return false
  visit.readRequested = true
  return true
}

// 只在前台保留历史订阅。已读确认还必须等到官方页面到达本次目标。
function WebHistory({ scope, visit, ready }) {
  const { sessions } = visit.source
  useLayoutEffect(() => {
    if (ready) return
    const binding = sessions.binding(visit.raw)
    if (!binding) return
    opening.set(binding, visit)
    return () => { opening.delete(binding) }
  }, [visit, visit.raw, ready])
  useEffect(() => visit.source.web.observeInputs(visit.raw, visit.drafts.history), [visit, visit.raw])
  const row = useSyncExternalStore(sessions.list.subscribe, () => sessions.list.getSnapshot().byId[visit.raw])
  useEffect(() => {
    // 官方视图可能先结束渲染，稍后才收到标题和最后活动时间。同一轮的新时间仍属于已读。
    if (!ready || !row || row.blank || row.running) return
    const id = requestAnimationFrame(() => {
      if (scope.uiWorkspace.selection.getSnapshot().sessionId !== visit.id
        || document.visibilityState !== 'visible' || !document.hasFocus()) return
      const read = sessions.receipts.getSnapshot()[row.id]
      if ((read !== null || visit.readRequested) && read !== row.updatedAt) sessions.mark(row.id, false)
      visit.readRequested = false
    })
    return () => cancelAnimationFrame(id)
  }, [row, ready, sessions, scope, visit])
  return null
}

function HubFrame({ scope, visit, t, busy, discard }) {
  const frame = useRef(null)
  const [status, setStatus] = useState()
  const [prompt, setPrompt] = useState(visit)
  const [attempt, retry] = useState(0)
  const loading = !visit || status?.visit !== visit
  const error = loading ? undefined : status.error
  const indicator = Boolean(visit && loading && prompt === visit)
  // 同目录官方新建已经在首页，交接视图时保留画面但禁止输入。历史切换不能在新标题下显示旧正文。
  const hidden = loading && (!visit?.keepDraft || indicator)
  useLayoutEffect(() => {
    const element = frame.current
    return () => disposeAntigravityFrame(element)
  }, [error])
  useLayoutEffect(() => {
    const element = frame.current
    if (!visit) {
      setStatus(undefined)
      setPrompt(undefined)
      if (element) parkAntigravityFrame(element, discard)
      else discard()
      return
    }
    const { source } = visit
    const owner = new AbortController()
    const navigation = scope.uiWorkspace
    const selected = () => !owner.signal.aborted && navigation.selection.getSnapshot().sessionId === visit.id
    const timer = setTimeout(() => failed(), 60000)
    const hint = !visit.keepDraft ? setTimeout(() => setPrompt(visit), 200) : undefined
    function stopTimers() {
      clearTimeout(hint)
      clearTimeout(timer)
    }
    function failed(message) {
      if (!selected()) return
      stopTimers()
      owner.abort()
      disposeAntigravityFrame(element)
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
      failed, drafts: visit.drafts, usage: visit.usage,
      openFile: sidebar && ((path, line) => {
        if (!selected() || sidebar.mounted.getSnapshot() !== visit.id) return
        sidebar.openResource(sessionFileAddress(visit.id, path), line ? { params: { line } } : undefined)
      }),
      occupied() {
        if (selected()) busy(visit.id)
      },
      loading() {
        if (selected()) setPrompt(visit)
      },
      ready(confirmed) {
        if (!selected()) return
        stopTimers()
        setStatus({ visit, confirmed })
      },
      adopt(info) {
        if (!selected()) return
        source.web.adopt(visit.raw, info, select)
        visit.raw = info.sessionId
      },
      async draft(sameWorkspace) {
        if (!selected()) return
        const id = await source.sessions.create({ cwd: visit.info.cwd })
        // 新草稿独立取得视图，让原会话即使尚未首发也能交还给其他入口。
        if (!selected()) return
        const next = source.sessionId(id)
        if (sameWorkspace) visit.nextDraft = next
        navigation.openSession(next)
      },
      changed(rows) {
        if (selected()) source.web.changed(rows)
      },
    }
    void openAntigravityFrame(element, source, source.web.info(visit.raw) ?? visit.info, theme, callbacks, owner.signal)
      .catch(() => failed())
    return () => { stopTimers(); owner.abort() }
  }, [visit, attempt])

  return <div className={browser.content}>
    {visit && <WebHistory scope={scope} visit={visit} ready={!loading && status.confirmed} />}
    {!error && <iframe ref={frame} aria-label="Antigravity" inert={loading} hidden={hidden}
      className={hidden ? undefined : browser.frame} sandbox={WEB_BROWSER_SANDBOX} referrerPolicy="no-referrer" />}
    {(error || indicator) && <div role={error ? 'alert' : 'status'} className={browser.restore}>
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
  const activeId = info && !info.parentId ? sessionId : undefined
  const [blocked, setBlocked] = useState()
  const [panel, setPanel] = useState()
  const [dock, setDock] = useState(null)
  const visit = panel?.visit
  const canPark = sessionId && source?.brand !== 'antigravity'
  if (visit?.id !== activeId || (panel && !activeId && !canPark)) {
    setBlocked(undefined)
    if (activeId) {
      setPanel({ source, visit: { id: sessionId, raw: target.raw, source, info, usage: createSnapshotStore(null),
        keepDraft: visit?.nextDraft === sessionId, drafts: createAntigravityDrafts(source.id, info) } })
    } else setPanel(canPark ? { source: panel.source } : undefined)
    return null
  }
  function discard() {
    setPanel(current => current?.visit ? current : undefined)
  }
  if (blocked) return <Reconnect.Provider value={() => setBlocked(undefined)}>
    <ReadOnly scope={scope} id={blocked} reason={t('occupied')} />
    {children}
  </Reconnect.Provider>
  // 原生会话与官方面板占固定的兄弟位置。隐藏时不能移动 iframe，否则浏览器会销毁文档。
  return <>
    {!visit && children}
    {panel && <div hidden={!visit} className={visit ? conversation.root : undefined} data-antigravity-session={visit?.id}>
      {visit && <WebVisit.Provider value={{ visit, dock }}>{children}</WebVisit.Provider>}
      <HubFrame key={panel.source.id} {...{ scope, visit, t, discard }} busy={setBlocked} />
      {visit && <div className={input.root}>
        <div ref={setDock} className={input.dock} data-composer-dock="" />
      </div>}
    </div>}
  </>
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

/** 聚合页与独立页共用 DSH 的导航、标题和只读历史。只有本机选中的 agy 根会话可以操作官方页面。 */
export function installAntigravityWeb(ctx, combined, agents) {
  if (!agents.some(source => source.web || source.connection === 'web-ui')) return
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  ctx.inject(['uiWorkspace', 'conversation'], scope => {
    adaptSlot(scope, 'main.conversation', () => true, (inject, Native) => ({
      inject, component: function Conversation(props) {
        const header = useContext(WebVisit)
        const held = props.useSessions(list => list.byId[props.sessionId]?.hubActive)
        if (header) return props.renderSlot('conversation.header', {})
        return <>
          {held && <ReadOnly scope={scope} id={props.sessionId} reason={t('occupied')} />}
          <Native {...props} />
        </>
      },
    }), { optionalInject: true })
    if (!agents.some(source => source.web)) return
    const chat = ctx.locale.bind('chat')
    const label = ctx.locale.bind('codex.performance')
    const quotaText = ctx.locale.bind('codex.accountQuota')
    // 首发前 DSH 会隐藏标题栏的 utilities，只有角落插槽在空白会话仍然挂载。
    adaptSlot(scope, 'conversation.session.header.corner', () => true, (inject, Native) => ({
      inject, component: function DraftCorner(props) {
        const { visit, dock } = useContext(WebVisit) ?? {}
        // 官方页面没有 DSH 输入栏。仍从原生用量插槽取得同一个实时偏好。
        const performance = visit && scope.slots.entries('conversation.composer.dock')
          .find(entry => entry.options.id === 'usage')?.inject?.(props.sessionId)?.hooks?.performanceUsage
        return <>
          {visit && <DraftReview drafts={visit.drafts} t={t} />}
          {/* 标题栏持有 DSH 会话投影，底栏随主面板常驻。只移动统计控件，保留原 iframe。 */}
          {performance && dock && createPortal(<WebUsage key={props.sessionId} useProjection={props.useProjection}
            {...{ visit, dock, performance, t, chat, label, quotaText }} />, dock)}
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
