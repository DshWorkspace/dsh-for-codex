import { IconDatabaseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { cacheHitPercent } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { formatExactTokens, formatTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import dialog from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css'
import { formatWeekly } from '../native-chat/weekly-usage.js'
import { EfficiencyPill, Heading, Usage, UsagePages } from './efficiency.jsx'

function breakdown(row, total) {
  const weekly = formatWeekly(row.weekly)
  if (!weekly) return '—'
  if (!total) return weekly
  const share = row.weekly / total * 100
  return weekly + ' · ' + (share < 0.1 ? '<0.1' : Number(share.toFixed(1))) + '%'
}

/** 主线程的模型来自已有调用明细，只在浮卡打开时整理，不随每个轮尾订阅整段会话。 */
export function AgentUsageDetails({ stats, turnId, useProjection, label, t }) {
  const calls = useProjection('codexCallDetails', turns => turnId ? turns?.get(turnId) : turns)
  const models = new Set()
  for (const group of turnId ? [calls ?? []] : calls?.values() ?? []) {
    for (const call of group) if (call.model || call.turnModel) models.add(call.model || call.turnModel)
  }
  const rows = [{ ...stats.self, id: 'self', models: [...models], name: label('currentAgent') },
    ...stats.agents.filter(row => row.id)]
  const title = t(turnId ? 'message.turnUsage.title' : 'stats.dialog.usageTitle')
  const count = value => t('message.turnUsage.count', { count: formatExactTokens(value, t) })
  const hit = cacheHitPercent(stats.usage)
  return <>
    <Heading icon={<IconDatabaseOutlineRegular />} title={title} help={label('weeklyHelp')} label={label}>
      {stats.incomplete && label('usageIncomplete') + ' · '}{count(stats.usage.totalTokens)}
    </Heading>
    <dl className={dialog.details}>
      {hit != null && <><dt>{t('message.turnUsage.cacheHit')}</dt><dd>{hit}%</dd></>}
      <Usage usage={stats.usage} reasoningTokens={stats.usage.reasoningTokens} weekly={stats.weekly}
        forkOnly={!turnId && !!stats.inheritedUsage} label={label} t={t} />
    </dl>
    <UsagePages rows={rows} title={label('agents')} label={label} name={row => row.name}
      metric={() => label('agentShares')} value={row => breakdown(row, stats.weekly)}>
      {row => <dl className={dialog.details}>
        {!!row.models?.length && <><dt>{label('model')}</dt><dd className={dialog.route}>{row.models.join(', ')}</dd></>}
        {row.calls != null && <><dt>{label('agentCalls')}</dt><dd>{row.calls}</dd></>}
        {row.usage && <>
          <dt>Token</dt><dd>{count(row.usage.totalTokens)}</dd>
          <Usage usage={row.usage} reasoningTokens={row.usage.reasoningTokens} weekly={row.weekly}
            forkOnly={row.id === 'self' && !turnId && !!stats.inheritedUsage} label={label} t={t} />
        </>}
        {row.weekly == null && <><dt>{label('weeklyUsage')}</dt><dd>{label('usageIncomplete')}</dd></>}
      </dl>}
    </UsagePages>
  </>
}

/** 合计已经包含子代理，括号中保持同一周额度单位。点开后才展示相对本次消耗的占比。 */
export function AgentUsage({ stats, turnId, useProjection, label, t }) {
  const total = t('message.turnUsage.count', { count: formatTokens(stats.usage.totalTokens, t) })
  const hit = cacheHitPercent(stats.usage)
  const parts = turnId ? [t('message.turnUsage.consumed', { total })] : [total]
  if (!turnId && hit != null) parts.push(t('stats.cacheHit', { percent: hit }))
  parts.push(stats.incomplete ? label('usageIncomplete') : label('withAgents', {
    total: formatWeekly(stats.weekly, true), agents: formatWeekly(stats.subagentWeekly, true).replace(/^≈/, ''),
  }))
  const text = parts.join(' · ')
  return <EfficiencyPill turn={!!turnId} stat={turnId ? undefined : 'usage'} title={text} text={text} icon={<IconDatabaseOutlineRegular />}>
    <AgentUsageDetails {...{ stats, turnId, useProjection, label, t }} />
  </EfficiencyPill>
}
