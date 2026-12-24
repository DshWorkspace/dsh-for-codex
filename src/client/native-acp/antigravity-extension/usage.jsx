import { Fragment, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { Button, DisclosureRow, IconGaugeOutlineRegular, IconSparkleRegular, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import { formatMs } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-format.ts'
import dialog from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css'
import confirmation from '@deepseek-ai/dsh-client-ui-primitives/src/client/RiskConfirmation.module.css'
import { AccountQuota } from '../../native-dsh/account-quota.jsx'
import { formatWeekly as formatEstimate } from '../../native-chat/weekly-usage.js'
import { estimateAntigravityUsage } from '../usage.js'
import { weeklyMinutes } from '../../../shared/account-quota.js'

export const usageLabels = {
  zh: { session: '会话用量', estimated: '预计消耗', short: '5 小时额度', branch: '本分支新增', inherited: '继承的历史',
    duration: '用时', first: '首 Token 延迟', partial: '合计只覆盖有用量记录的轮次。' },
  en: { session: 'Session usage', estimated: 'Estimated usage', short: '5-hour quota', branch: 'Added in this fork',
    inherited: 'Inherited history', duration: 'Time', first: 'Time to first token', partial: 'Only turns with usage records are included.' },
}

function Details({ usage, durationMs, ttftMs, call, calls, quota, t, chat, label }) {
  const count = n => formatExactTokens(n, chat)
  const hit = usage?.cacheReadTokens != null && formatCacheHitPercent(usage.cacheReadTokens, usage.totalTokens - usage.outputTokens, 1)
  const estimates = estimateAntigravityUsage(calls, quota)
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
    {call && <><dt>{label('requests')}</dt><dd>{call.toolCount ?? 0}</dd></>}
    {estimates.map(({ key, group, minutes, value, branch }) => <Fragment key={key}>
      <dt>{t('estimated')} · {minutes === weeklyMinutes ? label('weekly') : t('short')}</dt>
      <dd>{branch && t('branch') + ' · '}{group} {formatEstimate(value)}</dd>
    </Fragment>)}
  </dl>
}

function Row({ title, usage, chat, children }) {
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<IconSparkleRegular />} title={title} open={open} onToggle={() => setOpen(!open)}
    expandable expandOnRowClick collapsedContent={usage && formatTokens(usage.totalTokens, chat) + ' tok'}>
    {open && children}
  </DisclosureRow>
}

function Turn({ turn, calls, copy }) {
  return <>
    <Details {...copy} {...turn} calls={calls} />
    {calls?.map(call => <Row key={call.step} chat={copy.chat} usage={call.usage}
      title={copy.label('callId', { number: call.index + 1 }) + (call.compaction ? ' · ' + copy.label('compaction') : '')
        + (call.inherited ? ' · ' + copy.t('inherited') : '')}>
      <Details {...copy} usage={call.usage} durationMs={call.callMs} call={call} calls={[call]} />
    </Row>)}
  </>
}

/** 只在明细打开期间订阅额度系数并构建列表。会话和轮尾始终引用同一份调用投影。 */
export function UsageReport({ stats, calls, usage, selected, source, t, chat, label }) {
  const quota = useSyncExternalStore(source.store.subscribe, source.store.getSnapshot, source.store.getSnapshot)
  const copy = { quota, t, chat, label }
  if (selected) return <Turn turn={stats.byTurn.get(selected)} calls={calls.get(selected)} copy={copy} />
  return <>
    <div className={dialog.title}>{label('counts', { turns: stats.byTurn.size, steps: stats.calls })}</div>
    {stats.partial && <p>{t('partial')}</p>}
    <Details {...copy} usage={usage} durationMs={stats.timedTurns ? stats.durationMs : undefined}
      ttftMs={stats.ttftTurns ? stats.ttftMs / stats.ttftTurns : undefined}
      calls={!stats.partial && Array.from(calls.values()).flat()} />
    {Array.from(stats.byTurn, ([id, turn]) => <Row key={id} usage={turn.usage} chat={chat}
      title={label('turnId', { number: id }) + ' · ' + label('callCount', { count: turn.calls ?? 0 })}>
      <Turn turn={turn} calls={calls.get(id)} copy={copy} />
    </Row>)}
  </>
}

export function WebUsage({ visit, useProjection, performance, t, chat, label, quotaText }) {
  const source = visit.source.accountQuota
  const detailed = useSyncExternalStore(performance.subscribe, performance.getSnapshot) === 'detailed'
  const stats = useProjection('codexStats')
  const calls = useProjection('acpCalls')
  const usage = useProjection('tokenUsage')
  const [step, show] = useState()
  const turnTitle = chat('message.turnUsage.title')
  const sessionTitle = t('session')
  useLayoutEffect(() => () => visit.usage.set(null), [visit])
  useLayoutEffect(() => {
    const steps = detailed && stats ? Array.from(stats.byTurn.values(), turn => turn.replyStep).filter(Number.isSafeInteger) : []
    const previous = visit.usage.getSnapshot()
    if (previous?.id === visit.raw && previous.label === turnTitle && previous.steps.length === steps.length
      && steps.every((step, index) => step === previous.steps[index])) return
    visit.usage.set({ id: visit.raw, steps, label: turnTitle, open: show })
  }, [visit, visit.raw, stats, detailed, turnTitle])
  const selected = typeof step === 'number' && stats && Array.from(stats.byTurn).find(([, v]) => v.replyStep === step)?.[0]
  const opened = stats && calls && (step === 'session' || selected)
  return <>
    {stats && <Tooltip label={sessionTitle} portal>
      <Button variant="ghost" size="sm" aria-label={sessionTitle} onClick={() => show('session')} icon={<IconGaugeOutlineRegular />}>
        {detailed && usage ? formatTokens(usage.totalTokens, chat) : null}
      </Button>
    </Tooltip>}
    <AccountQuota source={source} t={quotaText} header />
    {opened && <Modal className={confirmation.confirmation} contentClassName={confirmation.confirmationContent}
      open title={selected ? turnTitle + ' · ' + label('turnId', { number: selected }) : sessionTitle}
      closeLabel={t('close')} onClose={() => show(undefined)}>
      <UsageReport {...{ stats, calls, usage, selected, source, t, chat, label }} />
    </Modal>}
  </>
}
