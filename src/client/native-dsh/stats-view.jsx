import { useMemo } from 'react'
import { StatsView } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/StatsView.tsx'
import { efficiencyLabels } from './efficiency.jsx'
import { createStatsRows } from './stats.js'

export const statsLabels = {
  zh: {
    weeklyValue: efficiencyLabels.zh.weeklyValue,
    forkWeeklyValue: efficiencyLabels.zh.forkWeeklyValue,
    agentsTotal: '全量合计（含子代理）', incomplete: efficiencyLabels.zh.usageIncomplete,
    agentsScope: '用量合计包含子代理。展开只显示当前 Agent 的调用，计时和上下文窗口也只看当前 Agent。',
    recorded: '已记录用量', recordedHelp: '只合计提供用量的轮次。', acpTime: '仅显示有独立计时的模型用时。',
    acpTotal: '会话用量与输入框底栏一致。总用时为已记录轮次耗时之和。',
    'phase.reasoning': '推理 {time}', 'phase.reply': '回复 {time}', 'phase.tool': '工具 {time}',
    'phase.help': '仅计已记录的区间。每类内部去除重叠，不同类别可能同时进行。',
    'column.scope': '轮次 / 模型调用', 'column.scope.title': '展开查看模型调用。聊天步骤和待关联记录不计入调用数。',
    call: efficiencyLabels.zh.callId, chat: '聊天步骤 {number}', pending: '待关联 · 步骤 {number}', toggle: '展开或折叠{title}',
    summary: '{turns} 轮 · {steps} 次调用', turns: '{turns} 轮',
    'column.context.title': '本次输入含缓存读写。轮次可切换最新或累计输入。',
    'column.ttft.title': '整轮首 Token 延迟，合计按有记录的轮次取平均。',
    'column.model.title': '仅显示有独立计时的模型用时。Codex 通常只记录整轮耗时。',
    'column.tps': '整轮均速', 'column.tps.title': '已结束轮次的输出 Token 除以对应耗时，包含工具和等待。',
    'column.time.title': '整轮耗时。时间条中标出已知的首 Token 延迟和工具占用，重叠的工具区间只计一次。',
    'totals.full.title': '累计 Token 与输入框底栏一致，分支包含继承用量。总用时为已记录轮次耗时之和。',
    'step.started.title': '用量记录时间 {time}',
  },
  en: {
    weeklyValue: efficiencyLabels.en.weeklyValue,
    forkWeeklyValue: efficiencyLabels.en.forkWeeklyValue,
    agentsTotal: 'Full total (including subagents)', incomplete: efficiencyLabels.en.usageIncomplete,
    agentsScope: 'Totals include subagents. Call details, timings and context window refer to the current agent.',
    recorded: 'Recorded usage', recordedHelp: 'Only turns reporting usage are included.', acpTime: 'Only measured model time is shown.',
    acpTotal: 'Same usage as the composer. Time sums measured turn durations.',
    'phase.reasoning': 'Reasoning {time}', 'phase.reply': 'Reply {time}', 'phase.tool': 'Tools {time}',
    'phase.help': 'Recorded intervals only. Overlap counts once within each category. Categories may overlap.',
    'column.scope': 'Turn / Model call', 'column.scope.title': 'Expand for model calls. Chat steps and unmatched records do not count as calls.',
    call: efficiencyLabels.en.callId, chat: 'Chat step {number}', pending: 'Unmatched step {number}', toggle: 'Expand or collapse {title}',
    summary: '{turns} turns · {steps} calls', turns: '{turns} turns',
    'column.context.title': 'Input includes cache reads and writes. Choose latest or cumulative input per turn.',
    'column.ttft.title': 'Turn time to first token. The total shows the mean over measured turns.',
    'column.model.title': 'Requires separate model timing. Codex usually reports only turn duration.',
    'column.tps': 'Turn rate', 'column.tps.title': 'Output tokens per second for timed completed turns, including tools and waits.',
    'column.time.title': 'Turn duration with known first-token and tool time. Overlapping tool intervals count once.',
    'totals.full.title': 'Token totals match the composer and include inherited usage in forks. Time sums measured turn durations.',
    'step.started.title': 'Usage recorded at {time}',
  },
}

/** 保留原生表的分页、偏好和交互。只在统计页挂载时为当前事件窗口关联模型调用。 */
export function CodexStats({ eventSource, useStats, useProjection, label, t, acp, ...props }) {
  const native = useStats(value => value)
  const calls = useProjection(acp ? 'acpCalls' : 'codexCallDetails')
  const stats = useProjection('codexStats')
  const usage = useProjection('tokenUsage')
  const project = useMemo(createStatsRows, [eventSource])
  const window = eventSource.getSnapshot()
  const snapshot = useMemo(() => project(window, native, calls, stats, usage), [project, window, native, calls, stats, usage])
  function text(key, values) {
    if (stats?.agents && key === 'column.scope.title') return label('agentsScope')
    if (stats?.agents && key === 'totals.full') return label(stats.incomplete ? 'incomplete' : 'agentsTotal')
    if (key === 'totals.weekly') return label(snapshot.sessionTotals && stats?.inheritedUsage ? 'forkWeeklyValue' : 'weeklyValue', values)
    if (acp && key === 'column.model.title') return label('acpTime')
    if (acp && key === 'totals.full.title') return label(stats?.partial ? 'recordedHelp' : 'acpTotal')
    if (acp && stats?.partial && key === 'totals.full') return label('recorded')
    if (key === 'step.label' || key === 'step.toggle.aria') {
      const title = label(values.kind, { number: Math.abs(values.step) })
      return key === 'step.label' ? title : label('toggle', { title })
    }
    if (key === 'summary' && !values.steps) return label('turns', values)
    return Object.hasOwn(statsLabels.zh, key) ? label(key, values) : t(key, values)
  }
  return <StatsView {...props} useStats={read => read(snapshot)} useProjection={useProjection} t={text} />
}
