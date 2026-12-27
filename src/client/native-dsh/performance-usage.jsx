import { IconGaugeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { TurnUsagePanel } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.tsx'
import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { formatTokensPerSecond } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/message-chrome.ts'
import { formatExactTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import pill from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.module.css'
import actionStyles from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageIconActions.module.css'
import { adaptSlot } from './slot-adapter.js'
import { acpWorkspaceIdentity } from '../native-acp/workspace-id.js'
import { turnRate } from './rollout-projection.js'
import { formatWeekly, weeklyTotal } from '../native-chat/weekly-usage.js'
import { Efficiency, efficiencyLabels, TurnEnvironment } from './efficiency.jsx'
import { AgentUsage } from './subagent-usage.jsx'

const locale = 'codex.performance'
const dock = 'conversation.composer.dock'
const labels = {
  zh: {
    ...efficiencyLabels.zh,
    weeklyShort: '周额度{value}', withAgents: '周{total}（子代理 {agents}）',
    currentAgent: '当前 Agent', agents: '各 Agent 用量', agentCalls: '调用次数', agentShares: '周额度消耗 · 占合计',
    maxSteps: '已停止（达到最大步数）',
    recentInput: '最近输入 {tokens}', recorded: '已记录', input: '输入',
    counts: '{turns} 轮 · {steps} 次调用', turns: '{turns} 轮', duration: '累计轮次耗时',
    ttft: '平均首 Token 延迟', speed: '整轮均速（含工具和等待）', rate: '整轮 {rate}',
    turnDuration: '本轮耗时 {duration}', turnTtft: '首 Token {duration}', turnRate: '整轮均速 {rate}（含工具和等待）',
  },
  en: {
    ...efficiencyLabels.en,
    weeklyShort: 'Weekly quota {value}', withAgents: 'Week {total} (agents {agents})',
    currentAgent: 'Current agent', agents: 'Agent usage', agentCalls: 'Calls', agentShares: 'Weekly quota used · Share',
    maxSteps: 'Stopped (maximum steps reached)',
    recentInput: 'Last input {tokens}', recorded: 'Recorded', input: 'Input',
    counts: '{turns} turns · {steps} calls', turns: '{turns} turns', duration: 'Total turn time',
    ttft: 'Average turn TTFT', speed: 'Turn rate including tools and waits', rate: 'Overall {rate}',
    turnDuration: 'Turn time {duration}', turnTtft: 'TTFT {duration}', turnRate: '{rate} including tools and waits',
  },
}

export function SessionActivity({ Native, label, useProjection, t, ...props }) {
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

export function SessionUsage({ Native, label, t, ...props }) {
  const detailed = props.usePerformanceUsage(mode => mode === 'detailed')
  const usage = props.useProjection('tokenUsage')
  const stats = props.useProjection('codexStats')
  if (detailed && stats?.agents && usage) return <AgentUsage stats={stats} useProjection={props.useProjection} label={label} t={t} />
  const weekly = detailed && usage ? weeklyTotal(stats, usage) : undefined
  // TurnUsagePanel 自带推理明细，只有底栏原生会话面板需要补上该读数。
  const reasoning = usage?.cacheReadTokens != null ? usage.reasoningTokens : undefined
  function usageText(key, values) {
    if (key === 'message.turnUsage.title') key = 'stats.dialog.usageTitle'
    if (key === 'message.turnUsage.input' && usage?.cacheReadTokens == null) return label('input')
    if (key === 'stats.dialog.usageTitle' || key === 'stats.cacheHit' || key === 'message.turnUsage.consumed') {
      const parts = [t(key, values)]
      if (stats?.partial) parts.push(label('recorded'))
      if (detailed && stats?.latestInput != null && key === 'stats.dialog.usageTitle') {
        parts.push(label('recentInput', { tokens: t('message.turnUsage.count', { count: formatExactTokens(stats.latestInput, t) }) }))
      }
      if (parts.length > 1) return parts.join(' · ')
    }
    if (weekly != null && (key === 'stats.cacheHit' || key === 'stats.dialog.usageTitle')) {
      const text = stats.inheritedUsage ? label('forkWeeklyValue', { value: formatWeekly(weekly) })
        : key === 'stats.cacheHit' ? label('weeklyShort', { value: formatWeekly(weekly) })
          : label('weeklyUsage') + ' ' + formatWeekly(weekly)
      return t(key, values) + ' · ' + text
    }
    if (key !== 'message.turnUsage.output' || reasoning == null) return t(key, values)
    const tokens = t('message.turnUsage.count', { count: formatExactTokens(reasoning, t) })
    return t(key) + t('message.turnUsage.reasoning', { tokens })
  }
  // 原生会话面板要求完整的缓存分桶。缺失时复用可省略缓存行的轮次面板。
  if (usage && usage.cacheReadTokens == null) {
    return detailed && usage.totalTokens > 0 ? <TurnUsagePanel usage={usage} t={usageText} /> : null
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
  const usage = stats?.self ? stats.self.usage : stats?.usage
  const agents = stats?.agents && stats.usage
  function usageText(key, values) {
    if (key === 'message.turnUsage.input' && usage && usage.cacheReadTokens == null) return label('input')
    const text = props.t(key, values)
    if (stats?.weekly == null || agents) return text
    if (key === 'message.turnUsage.title') return text + ' · ' + label('weeklyUsage') + ' ' + formatWeekly(stats.weekly)
    if (key === 'message.turnUsage.consumed') return text + ' · ' + label('weeklyShort', { value: formatWeekly(stats.weekly) })
    return text
  }
  const inActions = !!node.data.closing?.finalNode.messageId
  const view = inActions && (usage || agents) ? { ...node, data: { ...node.data, tokenUsage: agents ? undefined : usage } } : node
  const slot = inActions ? 'conversation.chat.assistant-actions' : 'conversation.chat.turnTail'
  // 正常结束的轮次标题已有耗时。没有回复操作行时，仅在能补充首 Token 延迟或速度时重复展示。
  const durationMs = stats?.durationMs ?? turn?.end?.data.codexDurationMs
  const titleShowsTime = turn?.start && turn.end?.data.reason?.kind === 'completed'
  const showDuration = durationMs != null && (inActions || !titleShowsTime || (durationMs > 0 && !!usage))
  const timed = stats?.ttftMs != null || showDuration
  const showUsage = !!agents || !inActions && !!usage
  function renderWithTiming(name, owner, ...args) {
    const children = renderSlot(name, owner, ...args)
    if (name !== slot || !(timed || showUsage || hasCalls || environment)) return children
    const metrics = <>
      {timed && <TurnTiming durationMs={durationMs} ttftMs={stats?.ttftMs} usage={usage} label={label} t={props.t} />}
      {agents ? <AgentUsage stats={stats} turnId={turnId} useProjection={props.useProjection} label={label} t={props.t} />
        : showUsage && <TurnUsagePanel usage={usage} t={usageText} />}
      {hasCalls && <Efficiency turnId={turnId} useProjection={props.useProjection} label={label} t={props.t} />}
      {environment && <TurnEnvironment environment={environment} label={label} />}
    </>
    // turnTail 纵向排列各插件。统计控件单独复用消息操作行，其他插件仍保留原有位置。
    return <>{children}{inActions ? metrics : <div className={actionStyles.actions}>{metrics}</div>}</>
  }
  return <Native {...props} node={view} t={usageText} renderSlot={renderWithTiming} />
}

// 回放中的最后一条消息时间可能是模型开始生成的时间。仅对 DSH 耗时标题
// 使用和浮卡一致的整轮计时，保留时间线、消息时间和分支位置。
function AcpTurnProcess({ Native, node, label, t, ...props }) {
  const { turn } = node.location
  const id = turn?.start?.data.codexTurnId
  const duration = props.useProjection('codexStats', stats => stats?.byTurn.get(id)?.durationMs)
  if (duration != null && turn?.start && turn.end) {
    const end = { ...turn.end, time: turn.start.time + duration }
    node = { ...node, location: { ...node.location, turn: { ...turn, end } } }
  }
  // 同时覆盖原生标题和读屏提示，保留中断轮次的展开规则。
  const text = turn?.end?.data.acpInterruptReason === 'max_steps'
    ? (key, values) => key === 'message.stopped' ? label('maxSteps') : t(key, values)
    : t
  return <Native {...props} node={node} t={text} />
}

/** Codex 和 ACP 的底栏、轮次尾部共用 DSH 的「性能与用量」偏好。 */
export function installPerformanceUsage(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  for (const [slot, match, Component, applies = ownsSession] of [
    [dock, entry => entry.options.id === 'activity', SessionActivity],
    [dock, entry => entry.options.id === 'usage', SessionUsage],
    ['conversation.chat.node', entry => entry.options.key === 'turn-tail', TurnPerformance],
    ['conversation.chat.node', entry => entry.options.key === 'turn-process', AcpTurnProcess, acpWorkspaceIdentity],
  ]) {
    adaptSlot(ctx, slot, match, (inject, Native) => ({
      inject: (id, ...args) => ({ ...inject?.(id, ...args), codexPerformance: applies(id) }),
      component: ({ codexPerformance, ...props }) => codexPerformance
        ? <Component {...props} Native={Native} label={label} />
        : <Native {...props} />,
    }), { optionalInject: Component === AcpTurnProcess })
  }
}
