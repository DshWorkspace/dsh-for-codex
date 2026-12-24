import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { IconDatabaseOutlineRegular, IconInspectOutlineRegular, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import { placeTooltip } from '@deepseek-ai/dsh-client-ui-primitives/src/client/tooltip-placement.ts'
import { ActivityPill, UsagePill, formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { formatTokensPerSecond } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/message-chrome.ts'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import { formatMs } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-format.ts'
import dialog from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css'
import { SessionActivity, SessionUsage } from '../../native-dsh/performance-usage.jsx'
import { EfficiencyPill, Heading, UsageLink, UsagePages } from '../../native-dsh/efficiency.jsx'
import { turnRate } from '../../native-dsh/rollout-projection.js'
import { AccountQuota } from '../../native-dsh/account-quota.jsx'
import { formatWeekly as formatEstimate } from '../../native-chat/weekly-usage.js'
import { estimateAntigravityUsage } from '../usage.js'
import { weeklyMinutes } from '../../../shared/account-quota.js'

export const usageLabels = {
  zh: { session: '会话用量', details: '调用明细', estimated: '预计消耗', short: '5 小时额度', branch: '本分支新增', inherited: '继承的历史',
    duration: '用时', first: '首 Token 延迟', partial: '合计只覆盖有用量记录的轮次。' },
  en: { session: 'Session usage', details: 'Call details', estimated: 'Estimated usage', short: '5-hour quota', branch: 'Added in this fork',
    inherited: 'Inherited history', duration: 'Time', first: 'Time to first token', partial: 'Only turns with usage records are included.' },
}

function Details({ usage, durationMs, ttftMs, call, calls, quota, t, chat, label }) {
  const count = n => formatExactTokens(n, chat)
  const hit = usage?.cacheReadTokens != null && formatCacheHitPercent(usage.cacheReadTokens, usage.totalTokens - usage.outputTokens, 1)
  const estimates = estimateAntigravityUsage(calls, quota)
  const speed = !call ? turnRate(usage?.outputTokens, durationMs) : undefined
  return <dl className={dialog.details}>
    {call?.model && <><dt>{label('model')}</dt><dd className={dialog.route}>{call.model}</dd></>}
    {usage && <>
      <dt>{chat('stats.dialog.usageTitle')}</dt><dd>{count(usage.totalTokens)}</dd>
      <dt>{label('fresh')}</dt><dd>{count(usage.uncachedInputTokens)}</dd>
      {usage.cacheReadTokens != null && <><dt>{label('cached')}</dt><dd>{count(usage.cacheReadTokens)}</dd></>}
      {hit && <><dt>{chat('message.turnUsage.cacheHit')}</dt><dd>{hit}%</dd></>}
      <dt>{label('output')}</dt><dd>{count(usage.outputTokens)}</dd>
      {usage.reasoningTokens != null && <>
        <dt>{label('thought')}</dt><dd>{count(usage.reasoningTokens)}</dd>
        <dt>{label('content')}</dt><dd>{count(usage.outputTokens - usage.reasoningTokens)}</dd>
      </>}
    </>}
    {durationMs != null && <><dt>{t('duration')}</dt><dd>{formatMs(durationMs)}</dd></>}
    {ttftMs != null && <><dt>{t('first')}</dt><dd>{formatMs(ttftMs)}</dd></>}
    {speed != null && <><dt>{label('speed')}</dt><dd>{chat('message.tokensPerSecond', { tps: formatTokensPerSecond(speed) })}</dd></>}
    {call && <><dt>{label('requests')}</dt><dd>{call.toolCount ?? 0}</dd></>}
    {estimates.map(({ key, group, minutes, value, branch }) => <Fragment key={key}>
      <dt>{t('estimated')} · {minutes === weeklyMinutes ? label('weekly') : t('short')}</dt>
      <dd>{branch && t('branch') + ' · '}{group} {formatEstimate(value)}</dd>
    </Fragment>)}
  </dl>
}

function Turn({ turn, calls, copy }) {
  const [list, show] = useState(false)
  const { label, t, chat } = copy
  if (list && calls?.length) return <UsagePages rows={calls.map(call => ({ call }))} back={() => show(false)}
    label={label} title={label('all')} metric={() => chat('stats.dialog.usageTitle')}
    name={({ call }) => label('callId', { number: call.index + 1 }) + (call.compaction ? ' · ' + label('compaction') : '')
      + (call.inherited ? ' · ' + t('inherited') : '')}
    value={({ call }) => call.usage ? formatExactTokens(call.usage.totalTokens, chat) : label('unknown')}>
    {({ call }) => <Details {...copy} usage={call.usage} durationMs={call.callMs} call={call} calls={[call]} />}
  </UsagePages>
  return <>
    <Details {...copy} {...turn} calls={calls} />
    {!!calls?.length && <UsageLink title={label('all')} onClick={() => show(true)}>
      {label('callCount', { count: calls.length })}
    </UsageLink>}
  </>
}

/** 会话和轮次共用 DSH 统计浮卡的标题、明细和分页。不会把所有调用一口气铺满屏幕。 */
function UsageReport({ stats, calls, usage, selected, copy }) {
  const [list, show] = useState(false)
  const { t, chat, label } = copy
  if (selected) return <>
    <Heading icon={<IconDatabaseOutlineRegular />} title={chat('message.turnUsage.title')}>
      {label('turnId', { number: selected })}
    </Heading>
    <Turn turn={stats.byTurn.get(selected)} calls={calls.get(selected)} copy={copy} />
  </>
  const counts = label('counts', { turns: stats.byTurn.size, steps: stats.calls })
  if (list) return <UsagePages rows={Array.from(stats.byTurn, ([turn, data]) => ({ turn, data }))} back={() => show(false)}
    label={label} title={t('session')} metric={() => chat('stats.dialog.usageTitle')}
    name={({ turn, data }) => label('turnId', { number: turn }) + ' · ' + label('callCount', { count: data.calls ?? 0 })}
    value={({ data }) => data.usage ? formatExactTokens(data.usage.totalTokens, chat) : label('unknown')}>
    {({ turn, data }) => <Turn turn={data} calls={calls.get(turn)} copy={copy} />}
  </UsagePages>
  return <>
    <Heading icon={<IconInspectOutlineRegular />} title={t('session')}>
      <UsageLink title={counts} onClick={() => show(true)}>{counts}</UsageLink>
    </Heading>
    {stats.partial && <p>{t('partial')}</p>}
    <Details {...copy} usage={usage} durationMs={stats.timedTurns ? stats.durationMs : undefined}
      ttftMs={stats.ttftTurns ? stats.ttftMs / stats.ttftTurns : undefined}
      calls={!stats.partial && Array.from(calls.values()).flat()} />
  </>
}

// 跨文档按钮不能作 CSS 锚点。沿用 DSH 的视口定位规则，切换明细时按新尺寸重新选边。
function positionPanel(panel, anchor) {
  const position = () => {
    const { width, height } = panel.getBoundingClientRect()
    const point = placeTooltip({ anchor: anchor(), width, height, viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight, side: 'top', align: 'center', gap: 8 })
    panel.style.left = point.left + 'px'
    panel.style.top = point.top + 'px'
  }
  position()
  const observer = new ResizeObserver(position)
  observer.observe(panel)
  window.addEventListener('resize', position)
  return () => {
    observer.disconnect()
    window.removeEventListener('resize', position)
  }
}

// Firefox 132 忽略 anchor()，原生底栏浮卡会停在窗口右上角。只跟踪本底栏按钮打开的统计卡。
function useDockPlacement(dock) {
  useLayoutEffect(() => {
    if (CSS.supports('left', 'anchor(left)')) return
    let release, panel
    const observer = new MutationObserver(records => {
      if (!panel?.isConnected) {
        release?.()
        panel = release = undefined
      }
      const active = dock.querySelector('button[aria-haspopup="dialog"][aria-expanded="true"]')
      if (!active || panel) return
      for (const record of records) for (const node of record.addedNodes) {
        if (!node.classList?.contains(dialog.panel)) continue
        panel = node
        release = positionPanel(panel, () => active.getBoundingClientRect())
        return
      }
    })
    observer.observe(document.body, { childList: true })
    return () => { observer.disconnect(); release?.() }
  }, [dock])
}

function TurnPanel({ anchor, title, close, children }) {
  const ref = useRef(null)
  useDismissOnOutsidePointer(ref, true, close)
  useEffect(() => {
    const escape = event => { if (event.key === 'Escape') close() }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [close])
  useLayoutEffect(() => positionPanel(ref.current, () => anchor), [anchor])
  return createPortal(<div className={dialog.panel} ref={ref} role="dialog" aria-label={title}>
    {children}
  </div>, document.body)
}

function estimateText(calls, { quota, t, label }) {
  return estimateAntigravityUsage(calls, quota).map(({ minutes, value, branch }) =>
    (branch ? t('branch') + ' · ' : '') + (minutes === weeklyMinutes ? label('weekly') : t('short')) + ' ' + formatEstimate(value))
}

// 只把当前会话的轮尾可见文字送进 iframe。逐次明细、工作目录和账户快照始终留在父页面。
export function replyReadings(stats, calls, copy) {
  const { chat } = copy
  const steps = [], readings = []
  for (const [id, turn] of stats.byTurn) {
    if (!Number.isSafeInteger(turn.replyStep)) continue
    const parts = []
    if (turn.usage) {
      const total = chat('message.turnUsage.count', { count: formatTokens(turn.usage.totalTokens, chat) })
      parts.push(chat('message.turnUsage.consumed', { total }))
    }
    if (turn.durationMs != null) parts.push(formatDuration(turn.durationMs, chat))
    parts.push(...estimateText(calls.get(id), copy))
    steps.push(turn.replyStep)
    readings.push(parts.join(' · '))
  }
  return { steps, readings }
}

export function WebUsage({ visit, dock, useProjection, performance, t, chat, label, quotaText }) {
  useDockPlacement(dock)
  const source = visit.source.accountQuota
  const mode = useSyncExternalStore(performance.subscribe, performance.getSnapshot, performance.getSnapshot)
  const detailed = mode === 'detailed'
  const stats = useProjection('codexStats')
  const calls = useProjection('acpCalls')
  const usage = useProjection('tokenUsage')
  const quota = useSyncExternalStore(source.store.subscribe, source.store.getSnapshot, source.store.getSnapshot)
  const copy = useMemo(() => ({ quota, t, chat, label }), [quota, t, chat, label])
  const [panel, setPanel] = useState()
  const [generation, resetDock] = useState(0)
  const turnTitle = chat('message.turnUsage.title')
  const items = useMemo(() => detailed && stats && calls ? replyReadings(stats, calls, copy)
    : { steps: [], readings: [] }, [detailed, stats, calls, copy])
  const estimate = useMemo(() => detailed && !stats?.partial && calls && quota?.rates?.length
    ? estimateText(Array.from(calls.values()).flat(), copy).join(' · ') : '', [detailed, stats, calls, copy])
  function usageText(key, values) {
    const text = chat(key, values)
    return estimate && (key === 'stats.cacheHit' || key === 'stats.dialog.usageTitle') ? text + ' · ' + estimate : text
  }
  const selected = panel && detailed && stats && Array.from(stats.byTurn).find(([, v]) => v.replyStep === panel.step)?.[0]
  useLayoutEffect(() => () => visit.usage.set(null), [visit])
  useLayoutEffect(() => {
    // iframe 内的点按不会触发父页面的 outside-pointer。只在原生浮卡已打开时释放其本地状态。
    const dismissDock = () => {
      if (dock.querySelector('button[aria-haspopup="dialog"][aria-expanded="true"]')) resetDock(n => n + 1)
      dock.querySelector('[popover]:popover-open')?.hidePopover()
    }
    if (panel && !selected) setPanel(undefined)
    visit.usage.set({ id: visit.raw, ...items, label: turnTitle, selected: selected ? panel.step : undefined,
      open(step, anchor) {
        dismissDock()
        setPanel(last => last?.step === step ? undefined : { step, anchor })
      },
      dismiss() {
        dismissDock()
        setPanel(undefined)
      },
    })
  }, [visit, visit.raw, items, turnTitle, panel, selected, dock])
  const common = { useProjection, usePerformanceUsage: read => read(mode), label }
  return <>
    {stats && <Fragment key={generation}>
      {/* Web UI 不挂载 DSH 聊天树。只使用完整统计投影，无页面内聊天节点可供回退。 */}
      <SessionActivity Native={ActivityPill} {...common} useChat={() => []} t={chat} />
      <SessionUsage Native={UsagePill} {...common} t={usageText} />
      {detailed && calls?.size > 0 && <EfficiencyPill title={t('session')} text={t('details')} icon={<IconInspectOutlineRegular />}>
        <UsageReport {...{ stats, calls, usage, copy }} />
      </EfficiencyPill>}
    </Fragment>}
    <AccountQuota source={source} t={quotaText} />
    {selected && <TurnPanel key={panel.step} anchor={panel.anchor} title={turnTitle} close={() => setPanel(undefined)}>
      <UsageReport {...{ stats, calls, usage, selected, copy }} />
    </TurnPanel>}
  </>
}
