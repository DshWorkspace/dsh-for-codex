import { Button, MenuSurface, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { fiveHourMinutes, weeklyMinutes, liveQuotaWindows, nextQuotaReset } from '../../shared/account-quota.js'
import css from './account-quota.module.css'

const slot = 'conversation.input.right'
const locale = 'codex.accountQuota'
const lowQuota = 10
const copy = {
  zh: { close: '关闭', title: '{source} 账户额度', summary: '{source} 账户额度，剩余 {percent}%',
    splitSummary: '{source} 账户额度，5 小时剩余 {short}%，7 天剩余 {week}%',
    viewQuota: '查看 {source} 账户额度', lastUpdated: '额度暂未更新，上次读取于 {time}',
    remaining: '剩余 {percent}%', resetsAt: '{time} 重置', resetsIn: '{duration}后重置',
    shortDays: '{count} 天', shortHours: '{count} 小时', shortMinutes: '{count} 分钟',
    minutes: '{count} 分钟限额', hours: '{count} 小时限额',
    days: '{count} 天限额', weekly: '每周限额', primary: '主要限额', secondary: '次要限额', plan: '订阅限额', dateLocale: 'zh-CN' },
  en: { close: 'Close', title: '{source} account limits', summary: '{source} usage, {percent}% left',
    splitSummary: '{source} usage, {short}% left for 5 hours, {week}% left for 7 days',
    viewQuota: 'View {source} account limits', lastUpdated: 'Quota refresh pending. Last read at {time}',
    remaining: '{percent}% left', resetsAt: 'Resets {time}', resetsIn: 'Resets in {duration}',
    shortDays: '{count}d', shortHours: '{count}h', shortMinutes: '{count}m',
    minutes: '{count}-minute limit', hours: '{count}-hour limit',
    days: '{count}-day limit', weekly: 'Weekly limit', primary: 'Primary limit', secondary: 'Secondary limit', plan: 'Plan limit', dateLocale: 'en' },
}
const emptyWindows = []
const maximumTimeout = 2_147_483_647

function windowLabel({ key, minutes, label }, t) {
  if (!minutes) return label ?? t(['primary', 'secondary'].includes(key) ? key : 'plan')
  if (minutes === weeklyMinutes) return t('weekly')
  if (minutes % 1440 === 0) return t('days', { count: minutes / 1440 })
  if (minutes % 60 === 0) return t('hours', { count: minutes / 60 })
  return t('minutes', { count: minutes })
}

function QuotaArc({ path, remaining }) {
  return <g data-low={remaining < lowQuota || undefined}>
    <path className={css.track} d={path} />
    {remaining > 0 && <path className={css.arc} d={path} pathLength="100" strokeDasharray={`${remaining} 100`} />}
  </g>
}

function QuotaRing({ remaining, short, week, format }) {
  const low = remaining < lowQuota
  const split = Number.isFinite(short) && Number.isFinite(week)
  // 只有单弧沿用低余量放大刻度。两段各自按完整周期的百分比填充。
  const arc = low ? remaining * (100 / lowQuota) : remaining
  return <>
    <svg viewBox="0 0 20 20" width="20" height="20" data-low={low && !split || undefined} aria-hidden="true">
      {split ? <>
        <QuotaArc path="M 3.07 6 A 8 8 0 0 1 16.93 6" remaining={short} />
        <QuotaArc path="M 17.83 8.34 A 8 8 0 1 1 2.17 8.34" remaining={week} />
      </> : <>
        <circle className={css.track} cx="10" cy="10" r="8" />
        {remaining > 0 && <circle className={css.arc} cx="10" cy="10" r="8" pathLength="100"
          strokeDasharray={`${arc} 100`} transform="rotate(-90 10 10)" />}
      </>}
      {!low && <circle className={css.center} cx="10" cy="10" r="2.5" />}
    </svg>
    {low && <span className={css.reading} aria-hidden="true">{format(remaining)}</span>}
  </>
}

function resetLabel(resetsAt, now, t) {
  const minutes = Math.ceil((resetsAt * 1000 - now) / 60_000)
  if (minutes <= 0) {
    const format = new Intl.DateTimeFormat(t('dateLocale'), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    return t('resetsAt', { time: format.format(resetsAt * 1000) })
  }
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const parts = days ? [['shortDays', days], ['shortHours', hours % 24]]
    : [['shortHours', hours], ['shortMinutes', minutes % 60]]
  return t('resetsIn', { duration: parts.filter(([, count]) => count).map(([key, count]) => t(key, { count })).join(' ') })
}

function QuotaWindow({ window, now, t, format }) {
  const title = windowLabel(window, t)
  const hasPercent = Number.isFinite(window.remaining)
  const amount = [format(window.amount), window.unit].filter(Boolean).join(' ')
  return <li className={css.window}>
    <h2 className={css.title}>{window.group ? `${window.group} · ${title}` : title}</h2>
    <div className={css.meta}>
      {window.resetsAt != null && <span>{resetLabel(window.resetsAt, now, t)}</span>}
      <span className={css.remaining}>{hasPercent ? t('remaining', { percent: format(window.remaining) }) : amount}</span>
    </div>
    {hasPercent && <progress className={css.meter} data-low={window.remaining < lowQuota || undefined}
      max={100} value={window.remaining} aria-hidden="true" />}
  </li>
}

function lowestRemaining(windows, minutes) {
  const values = windows.filter(window => Number.isFinite(window.remaining)
    && (minutes === undefined || window.minutes === minutes)).map(window => window.remaining)
  return values.length ? Math.min(...values) : undefined
}

export function AccountQuota({ source, t, header = false }) {
  const [open, setOpen] = useState(false)
  const { store, name } = source
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const id = useId()
  const panel = useRef(null)
  const [time, setTime] = useState(Date.now)
  const now = Date.now()
  const windows = snapshot?.staleUntil <= now ? emptyWindows : liveQuotaWindows(snapshot?.windows ?? emptyWindows, now)
  const available = windows.length > 0
  const expiresAt = Math.min(nextQuotaReset(windows, now), snapshot?.staleUntil ?? Infinity)
  useEffect(() => source.watch?.(), [source])
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return
    const delay = Math.max(0, expiresAt - Date.now())
    const timer = setTimeout(() => setTime(Date.now()), Math.min(maximumTimeout, delay))
    return () => clearTimeout(timer)
  }, [expiresAt, time])
  useEffect(() => {
    if (open) {
      void source.refresh?.()
      const timer = setInterval(() => setTime(Date.now()), 30_000)
      return () => clearInterval(timer)
    }
    const element = panel.current
    if (!element) return
    let timer
    const updateTime = () => setTime(Date.now())
    // 原生浮层负责开关，倒计时只在展开时更新。
    const onToggle = event => {
      clearInterval(timer)
      if (event.newState !== 'open') return
      updateTime()
      void source.refresh?.()
      timer = setInterval(updateTime, 30_000)
    }
    element.addEventListener('toggle', onToggle)
    return () => {
      element.removeEventListener('toggle', onToggle)
      clearInterval(timer)
    }
  }, [available, source, open])
  if (!available) return null
  const anchorName = `--codex-account-quota-${id.replaceAll(':', '')}`
  const short = lowestRemaining(windows, fiveHourMinutes)
  const week = lowestRemaining(windows, weeklyMinutes)
  const split = Number.isFinite(short) && Number.isFinite(week)
  const remaining = split ? Math.min(short, week) : lowestRemaining(windows)
  const numbers = new Intl.NumberFormat(t('dateLocale'), { maximumFractionDigits: 1 })
  const format = value => Number.isFinite(value) ? numbers.format(value) : ''
  const title = t('title', { source: name })
  const summary = split ? t('splitSummary', { source: name, short: format(short), week: format(week) })
    : Number.isFinite(remaining) ? t('summary', { source: name, percent: format(remaining) })
      : t('viewQuota', { source: name })
  const details = <>
    {snapshot?.staleUntil && <div className={css.meta}>{t('lastUpdated', {
      time: new Intl.DateTimeFormat(t('dateLocale'), { hour: 'numeric', minute: '2-digit' }).format(snapshot.updatedAt),
    })}</div>}
    <ul className={css.windows}>
      {windows.map(window => <QuotaWindow key={window.key} window={window} now={now} t={t} format={format} />)}
    </ul>
  </>
  // 标题栏上方没有输入区浮层所需的空间，改用 DSH 原生对话框承载相同的额度明细。
  return <>
    <Tooltip label={summary} side={header ? 'bottom' : 'top'} delayMs={300} portal>
      <Button className={css.trigger} size="sm" variant="ghost" aria-label={summary}
        {...(header ? { onClick: () => setOpen(true) } : { popoverTarget: id, style: { anchorName } })}>
        <QuotaRing remaining={remaining} short={short} week={week} format={format} />
      </Button>
    </Tooltip>
    {header ? <Modal open={open} title={title} closeLabel={t('close')} onClose={() => setOpen(false)}>{details}</Modal>
      : <section ref={panel} id={id} popover="auto" aria-label={title} className={css.panel} style={{ positionAnchor: anchorName }}>
        <MenuSurface className={css.content}>{details}</MenuSurface>
      </section>}
  </>
}

function AccountQuotaSlot({ source, t }) {
  return source && <AccountQuota key={source.id} source={source} t={t} />
}

/** 输入栏复用同一个原生插槽，并通过会话身份取得对应账户的额度。 */
export function installAccountQuota(ctx, sourceForSession) {
  ctx.effect(() => ctx.locale.register(locale, copy))
  ctx.inject(['sessions'], scope => scope.slots.inject(slot, () => scope.slots.register({
    name: slot, id: 'codex-account-quota', order: 100, locale,
    inject: sessionId => ({ source: scope.sessions.binding(sessionId) ? sourceForSession(sessionId) : undefined }),
  }, AccountQuotaSlot)))
}
