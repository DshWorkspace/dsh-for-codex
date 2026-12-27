import { aggregateTotals, aggregateTurn } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-aggregate.ts'
import { foldEvent, newState, stepMetrics, toolSpanUnion } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-fold.ts'
import { cacheHitRate } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-usage.ts'
import { formatTokens } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-format.ts'
import { billedInputTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { modelToolOwners } from '../../shared/model-call-tools.js'
import { cancelledToolId } from '../native-chat/tools.js'
import { formatWeekly, weeklyCall, weeklyTotal } from '../native-chat/weekly-usage.js'
import { turnRate, updateCodexStats } from './rollout-projection.js'

/** 每类只计有依据的时间区间，跨调用的重叠也只算一次。不同阶段可以同时进行。 */
export function phaseTimes(calls, tool) {
  const reasoning = toolSpanUnion(calls.flatMap(call => call.reasoningSpans ?? []))
  const reply = toolSpanUnion(calls.flatMap(call => call.replySpans ?? []))
  if (reasoning != null || reply != null || tool != null) return { reasoning, reply, tool }
}

/** 压缩前后读数和压缩调用的输入相互独立。缺值只标明已知的一侧。 */
export function compactionChange({ before, after }) {
  if (before == null && after == null) return ''
  const sizes = formatTokens(before) + ' → ' + formatTokens(after)
  if (!(before > 0) || after == null) return sizes
  const change = (after - before) / before * 100
  return sizes + ' (' + (change < 0 ? '−' : change > 0 ? '+' : '') + Math.abs(change).toFixed(1) + '%)'
}

function stepUsage(usage) {
  if (!usage) return null
  return { inputTokens: usage.uncachedInputTokens, cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens, outputTokens: usage.outputTokens }
}

function inputTokens(usage) {
  return usage.totalTokens == null ? billedInputTokens(usage) : usage.totalTokens - usage.outputTokens
}

function usageCells(usage) {
  if (!usage) return {}
  return {
    cacheContext: inputTokens(usage), cacheRead: usage.cacheReadTokens ?? null, cacheWrite: usage.cacheWriteTokens ?? null,
    cacheHit: cacheHitRate(stepUsage(usage)), output: usage.outputTokens,
  }
}

// 用同一份工具身份和启动区间归属执行。原生标题只标组首，不能据相邻标题推断后台工具的归属。
function responseOwners(calls, events, running) {
  const items = events.filter(event => event.type === 'tool/call' && event.data.codexTool).map(event => event.data.codexTool)
  const owners = modelToolOwners(calls, items, running)
  for (const call of calls) {
    if (call.messageId) owners.set(call.messageId, call)
    for (const tool of call.tools ?? []) owners.set(cancelledToolId(tool.id), call)
  }
  return owners
}

/** 只重组统计表中的明细。工具参数、结果裁剪和回答预览仍由 DSH 的统计折叠器处理。 */
function responseSteps(turn, events, calls, running, rates) {
  const owners = responseOwners(calls, events, running)
  const groups = new Map(calls.map(call => [call.index + 1, newState(turn, call.index + 1)]))
  const times = new Map()
  for (const event of events) {
    const { type, data } = event
    if (!calls.length && type === 'step/start') {
      groups.set(-data.step, newState(turn, -data.step))
      continue
    }
    let id
    if (type === 'tool/call') id = data.callId
    else if (type === 'tool/result') id = data.message.source.callId
    else if (type === 'assistant/message') {
      if (data.message.content.every(block => block.type === 'reasoning')) continue
      id = data.message.id
    } else continue
    const owner = owners.get(id)
    // 未关联的聊天步骤使用独立的折叠键，迟到的响应不会继承该步骤的展开状态。
    const key = owner ? owner.index + 1 : -data.step
    const state = groups.get(key) ?? newState(turn, key)
    if (!times.has(key)) times.set(key, event.time)
    let time = event.time
    if (type === 'tool/call' && data.codexTool) time = data.codexTool.startedAtMs
    if (type === 'tool/result') {
      time = data.codexCompletedAtMs ?? data.acpCompletedAtMs
      const start = state.pending.get(id)
      if (!Number.isFinite(start) || !Number.isFinite(time) || time < start) {
        // 无可靠区间的结果仍可展开，但不参与耗时和并行区间计算。
        state.pending.delete(id)
        state.toolOpen--
        time = null
      }
    }
    const next = foldEvent(state, { ...event, time })
    // 原生折叠器将空的结束时间当作 0 参与减法，明细也必须保留未知值。
    if (type === 'tool/result' && time === null) next.calls.get(id).ms = null
    groups.set(key, next)
  }
  const steps = []
  const executions = []
  for (const [key, state] of groups) {
    const call = key > 0 ? calls[key - 1] : undefined
    state.usage = stepUsage(call?.usage)
    state.ended = !running || state.toolOpen === 0
    executions.push(...state.calls.values())
    const step = stepMetrics(state)
    steps.push({ ...step, aborted: false, toolPending: state.toolOpen,
      codexTimes: phaseTimes(call ? [call] : [], step.toolWall),
      compactionChange: call?.compaction && compactionChange(call.compaction),
      weekly: formatWeekly(weeklyCall(call, rates)),
      codexKind: call ? 'call' : calls.length ? 'pending' : 'chat',
      eventTime: call?.time ?? times.get(key), recordedAt: call?.time, inputDelta: call?.inputDelta })
  }
  return { steps, toolWall: toolSpanUnion(executions) }
}

function projectTurn(events, calls, stats, rates) {
  const start = events[0]
  const end = events.at(-1)
  const running = end.type !== 'turn/end'
  const { steps, toolWall } = responseSteps(start.data.turn, events, calls, running, rates)
  const metrics = aggregateTurn(start.data.turn, steps)
  const duration = stats?.durationMs ?? end.data.codexDurationMs
  const usage = stats?.usage
  return {
    ...metrics, ...usageCells(usage), toolWall, codexTimes: phaseTimes(calls, toolWall),
    running, startTime: start.time, weekly: formatWeekly(stats?.weekly),
    interrupted: !running && end.data.reason.kind === 'aborted',
    aborted: !running && end.data.reason.kind === 'error',
    context: steps[calls.length - 1]?.context ?? null,
    cumulativeInput: usage ? inputTokens(usage) : metrics.cacheContext,
    wall: duration ?? null, ttft: stats?.ttftMs ?? null, ttftPending: 0, modelPending: 0,
    tps: turnRate((stats?.self ? stats.self.usage : usage)?.outputTokens, duration) ?? null,
  }
}

// 原生视图和调用投影分别发布，触发消息和压缩行可能在明细之后才到达。
function withNativeEvents(metrics, native) {
  if (!native) return metrics
  const { prompt, promptImages = [], promptSource, promptSender, compactions = [], events = [] } = native
  return { ...metrics, prompt, promptImages, promptSource, promptSender, compactions, events }
}

/** 原生汇总算法要求逐步解码计时。Codex 与底栏共用整轮统计，并独立保留会话累计输入。 */
function timingCells(stats) {
  return {
    ttft: stats.ttftTurns ? stats.ttftMs / stats.ttftTurns : null,
    ttftSum: stats.ttftTurns ? stats.ttftMs : undefined,
    tps: turnRate(stats.timedTokens, stats.timedMs) ?? null, model: null, ttftPending: 0, modelPending: 0,
  }
}

/** 按已加载轮次缓存明细。补页、同轮后缀重放及迟到用量只重算发生变化的轮次。 */
export function createStatsRows() {
  const cache = new WeakMap()
  let previous
  let groups
  return (window, native, calls, stats, usage) => {
    if (previous !== window) {
      groups = new Map()
      let group
      for (const { event, type } of window.entries) {
        if (type === 'transient') continue
        if (event.type === 'turn/start') {
          group = []
          groups.set(event.data.turn, group)
        }
        group.push(event)
      }
      previous = window
    }
    const original = new Map(native.turns.map(row => [row.turn, row]))
    const turns = []
    let stepCount = 0
    for (const [turn, events] of groups) {
      const start = events[0]
      const id = start.data.codexTurnId
      const details = calls?.get(id)
      const readings = stats?.byTurn.get(id)
      const row = original.get(turn)
      const old = cache.get(start)
      stepCount += readings?.calls ?? details?.length ?? 0
      const unchanged = old && old.details === details && old.readings === readings
        && (old.events === events || old.events.length === events.length && old.events.every((event, index) => event === events[index]))
      const metrics = unchanged ? old.metrics : projectTurn(events, details ?? [], readings, stats?.weeklyRates)
      const result = unchanged && old.row === row ? old.result : withNativeEvents(metrics, row)
      cache.set(start, { events, details, readings, row, metrics, result })
      turns.push(result)
    }
    const sessionTotals = stats && usage && {
      turnCount: stats.byTurn.size, stepCount: stats.calls, context: inputTokens(usage), ...usageCells(usage),
      weekly: formatWeekly(weeklyTotal(stats, usage)),
      ...timingCells(stats), wall: stats.timedTurns ? stats.durationMs : null,
      tool: null, toolWall: null, toolPending: 0,
    }
    const loaded = groups
    return {
      turns, stepCount, sessionTotals,
      get windowTotals() {
        const totals = aggregateTotals(turns)
        const selected = {}
        for (const events of loaded.values()) {
          const id = events[0].data.codexTurnId
          if (stats?.byTurn.has(id)) selected[id] = stats.byTurn.get(id)
        }
        const subset = updateCodexStats(undefined, selected)
        return { ...totals, context: totals.cacheContext, stepCount, ...(subset && timingCells(subset)),
          weekly: subset?.byTurn.size === turns.length ? formatWeekly(weeklyTotal(subset)) : undefined }
      },
    }
  }
}
