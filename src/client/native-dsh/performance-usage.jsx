import { IconGaugeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { TurnUsagePanel } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.tsx'
import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { formatTokensPerSecond } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/message-chrome.ts'
import { formatExactTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import pill from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.module.css'
import actionStyles from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageIconActions.module.css'
import { adaptSlot } from './slot-adapter.js'
import { turnRate } from './rollout-projection.js'
import { formatWeekly, weeklyTotal } from '../native-chat/weekly-usage.js'
import { Efficiency, efficiencyLabels, TurnEnvironment } from './efficiency.jsx'

const locale = 'codex.performance'
const dock = 'conversation.composer.dock'
const labels = {
  zh: {
    ...efficiencyLabels.zh,
    counts: '{turns} 轮 · {steps} 次调用', turns: '{turns} 轮', duration: '累计轮次耗时',
    ttft: '平均首 Token 延迟', speed: '整轮均速（含工具和等待）', rate: '整轮 {rate}',
    turnDuration: '本轮耗时 {duration}', turnTtft: '首 Token {duration}', turnRate: '整轮均速 {rate}（含工具和等待）',
  },
  en: {
    ...efficiencyLabels.en,
    counts: '{turns} turns · {steps} calls', turns: '{turns} turns', duration: 'Total turn time',
    ttft: 'Average turn TTFT', speed: 'Turn rate including tools and waits', rate: 'Overall {rate}',
    turnDuration: 'Turn time {duration}', turnTtft: 'TTFT {duration}', turnRate: '{rate} including tools and waits',
  },
}

function SessionActivity({ Native, label, useProjection, t, ...props }) {
  const stats = useProjection('codexStats')
  const detailed = props.usePerformanceUsage(mode => mode === 'detailed')
  const hasCalls = useProjection('codexCallDetails', turns => !!turns?.size)
  const efficiency = detailed && hasCalls && <Efficiency {...{ useProjection, label, t }} />
  if (!stats) return efficiency
  // 原生组件按模型步骤命名时间字段。只在这个组件内适配整轮读数和文案，
  // 避免其他统计消费者把工具等待算成模型解码时间。
  const display = {
    turns: stats.byTurn.size, steps: stats.calls || stats.byTurn.size,
    llmMs: stats.durationMs, toolMs: 0, ttftMs: stats.ttftMs, ttftSteps: stats.ttftTurns,
    decodeMs: stats.timedMs, decodeTokens: stats.timedTokens,
  }
  function activityText(key, values) {
    if (key === 'stats.counts') return label(stats.calls ? 'counts' : 'turns', values)
    if (key === 'stats.dialog.llmTime') return label('duration')
    if (key === 'stats.dialog.ttft') return label('ttft')
    if (key === 'stats.dialog.speed') return label('speed')
    if (key === 'message.tokensPerSecond') return label('rate', { rate: t(key, values) })
    return t(key, values)
  }
  return <>
    <Native {...props} t={activityText} useProjection={key => key === 'sessionStats' ? display : useProjection(key)} />
    {efficiency}
  </>
}

function SessionUsage({ Native, label, t, ...props }) {
  const detailed = props.usePerformanceUsage(mode => mode === 'detailed')
  const usage = props.useProjection('tokenUsage')
  const weekly = props.useProjection('codexStats', stats => detailed && usage ? weeklyTotal(stats, usage) : undefined)
  const reasoning = usage?.reasoningTokens
  function usageText(key, values) {
    if (weekly != null && (key === 'stats.cacheHit' || key === 'stats.dialog.usageTitle')) {
      return t(key, values) + ' · ' + label('weeklyValue', { value: formatWeekly(weekly) })
    }
    if (key !== 'message.turnUsage.output' || reasoning == null) return t(key, values)
    const tokens = t('message.turnUsage.count', { count: formatExactTokens(reasoning, t) })
    return t(key) + t('message.turnUsage.reasoning', { tokens })
  }
  return <Native {...props} t={usageText} />
}

function TurnTiming({ durationMs, ttftMs, usage, label, t }) {
  const rate = turnRate(usage?.outputTokens, durationMs)
  const duration = durationMs != null && formatDuration(durationMs, t)
  const first = ttftMs != null && label('turnTtft', { duration: t('duration.milliseconds', { milliseconds: ttftMs }) })
  const text = [
    duration && label('turnDuration', { duration }), first,
    rate != null && label('turnRate', {
      rate: t('message.tokensPerSecond', { tps: formatTokensPerSecond(rate) }),
    }),
  ].filter(Boolean).join(' · ')
  return <Tooltip label={text} openOnClick>
    <button type="button" className={pill.trigger} aria-label={text}>
      <IconGaugeOutlineRegular />
      <span className={pill.label}>{duration || first}</span>
    </button>
  </Tooltip>
}

function TurnPerformance({ Native, label, node, renderSlot, ...props }) {
  const turn = node.location.turn
  const turnId = turn?.start?.data.codexTurnId
  const environment = props.useProjection('codexTurnEnvironments', turns => turns?.get(turnId))
  const stats = props.useProjection('codexStats', value => value?.byTurn.get(turnId))
  const hasCalls = props.useProjection('codexCallDetails', turns => turns?.has(turnId))
  const detailed = props.usePerformanceUsage(mode => mode === 'detailed')
  if (!detailed) return <Native {...props} node={node} renderSlot={renderSlot} />
  // 轮次用量没有可靠的逐消息归属。直接交给原生轮尾面板，不伪造助手消息或流片段。
  const usage = stats?.usage
  function usageText(key, values) {
    const text = props.t(key, values)
    if (stats?.weekly == null || key !== 'message.turnUsage.consumed' && key !== 'message.turnUsage.title') return text
    return text + ' · ' + label('weeklyValue', { value: formatWeekly(stats.weekly) })
  }
  const inActions = !!node.data.closing?.finalNode.messageId
  const view = inActions && usage ? { ...node, data: { ...node.data, tokenUsage: usage } } : node
  const slot = inActions ? 'conversation.chat.assistant-actions' : 'conversation.chat.turnTail'
  // 正常结束的轮次标题已有耗时。没有回复操作行时，仅在能补充首 Token 延迟或速度时重复展示。
  const durationMs = stats?.durationMs ?? turn?.end?.data.codexDurationMs
  const titleShowsTime = turn?.start && turn.end?.data.reason?.kind === 'completed'
  const showDuration = durationMs != null && (inActions || !titleShowsTime || (durationMs > 0 && !!usage))
  const timed = stats?.ttftMs != null || showDuration
  const showUsage = !inActions && !!usage
  function renderWithTiming(name, owner, ...args) {
    const children = renderSlot(name, owner, ...args)
    if (name !== slot || !(timed || showUsage || hasCalls || environment)) return children
    const metrics = <>
      {timed && <TurnTiming durationMs={durationMs} ttftMs={stats?.ttftMs} usage={usage} label={label} t={props.t} />}
      {showUsage && <TurnUsagePanel usage={usage} t={usageText} />}
      {hasCalls && <Efficiency turnId={turnId} useProjection={props.useProjection} label={label} t={props.t} />}
      {environment && <TurnEnvironment environment={environment} label={label} />}
    </>
    // turnTail 纵向排列各插件。统计控件单独复用消息操作行，其他插件仍保留原有位置。
    return <>{children}{inActions ? metrics : <div className={actionStyles.actions}>{metrics}</div>}</>
  }
  return <Native {...props} node={view} t={usageText} renderSlot={renderWithTiming} />
}

/** 只改 Codex 会话的底栏和轮次尾部。两处共用 DSH 的「性能与用量」偏好。 */
export function installPerformanceUsage(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  for (const [slot, match, Component] of [
    [dock, entry => entry.options.id === 'activity', SessionActivity],
    [dock, entry => entry.options.id === 'usage', SessionUsage],
    ['conversation.chat.node', entry => entry.options.key === 'turn-tail', TurnPerformance],
  ]) {
    adaptSlot(ctx, slot, match, (inject, Native) => ({
      inject: (id, ...args) => ({ ...inject(id, ...args), codexPerformance: ownsSession(id) }),
      component: ({ codexPerformance, ...props }) => codexPerformance
        ? <Component {...props} Native={Native} label={label} />
        : <Native {...props} />,
    }))
  }
}
