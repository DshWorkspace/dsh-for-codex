import { goalCompletion } from '../../shared/goal-completion.js'
import { modelCallHeaders } from '../native-chat/model-calls.js'
import { weeklyTurn } from '../native-chat/weekly-usage.js'

function countTurn(stats, turn, sign) {
  if (!turn) return
  stats.calls += sign * (turn.calls ?? 0)
  if (turn.inheritedUsage) stats.inheritedUsage = sign > 0 ? turn.inheritedUsage : undefined
  if (turn.weekly != null) {
    stats.weeklySum += sign * turn.weekly
    stats.weeklyTokens += sign * turn.usage.totalTokens
    stats.weeklyCached += sign * turn.usage.cacheReadTokens
    stats.weeklyOutput += sign * turn.usage.outputTokens
  } else if (turn.calls || turn.usage?.totalTokens) stats.weeklyMissing += sign
  stats.durationMs += sign * (turn.durationMs ?? 0)
  if (turn.durationMs != null) stats.timedTurns += sign
  if (turn.ttftMs != null) {
    stats.ttftMs += sign * turn.ttftMs
    stats.ttftTurns += sign
  }
  // 还没有结束的轮次也会累计 Token。速度的分子与分母必须覆盖同一组轮次。
  const timedUsage = turn.self ? turn.self.usage : turn.usage
  if (turn.durationMs > 0 && timedUsage) {
    stats.timedMs += sign * turn.durationMs
    stats.timedTokens += sign * timedUsage.outputTokens
  }
}

/** 从全会话的增量记录维护统计，翻页和聊天窗口裁剪不改变合计。 */
export function updateCodexStats(previous, updates) {
  const stats = previous ? { ...previous, byTurn: new Map(previous.byTurn) }
    : { byTurn: new Map(), calls: 0, durationMs: 0, timedTurns: 0, ttftMs: 0, ttftTurns: 0, timedMs: 0, timedTokens: 0,
      weeklySum: 0, weeklyTokens: 0, weeklyCached: 0, weeklyOutput: 0, weeklyMissing: 0 }
  for (const [id, turn] of Object.entries(updates)) {
    countTurn(stats, stats.byTurn.get(id), -1)
    if (turn === null) stats.byTurn.delete(id)
    else stats.byTurn.set(id, turn)
    countTurn(stats, turn, 1)
  }
  return stats.byTurn.size ? stats : undefined
}

/** 快照、调用后缀与校准结果可分批抵达。仅在更换系数时重新换算所有轮次。 */
export function applyUsageFrame(previous, frame, calls) {
  const rates = 'weeklyRates' in frame ? frame.weeklyRates ?? undefined : previous?.weeklyRates
  if (!rates && !previous?.weeklyRates) return frame.turnStats ? updateCodexStats(previous, frame.turnStats) : previous
  const updates = { ...frame.turnStats }
  const changed = rates !== previous?.weeklyRates ? previous?.byTurn.keys() ?? [] : Object.keys(frame.turnModelCalls ?? {})
  for (const id of changed) {
    if (!Object.hasOwn(updates, id) && previous?.byTurn.has(id)) updates[id] = previous.byTurn.get(id)
  }
  for (const [id, turn] of Object.entries(updates)) {
    if (turn) updates[id] = { ...turn, weekly: weeklyTurn(turn, calls.get(id), rates) }
  }
  const stats = updateCodexStats(previous, updates)
  if (stats) stats.weeklyRates = rates
  return stats
}

/** 整轮均速包含工具与等待。无耗时或无输出用量时没有可展示的速度。 */
export function turnRate(tokens, durationMs) {
  if (tokens != null && durationMs > 0) return tokens / (durationMs / 1000)
}

/** 每个会话只为受补充记录影响的已加载轮次重新投影。历史替换和重连共用失效逻辑。 */
export function createRolloutProjection(rowsById, transcript, renderTurn, publish, headers, modelCalls) {
  const pendingRolloutTurns = new Set()
  let cancelledToolCalls = new Map()
  const turnWorkingDirectories = Object.create(null)
  const turnImageViews = Object.create(null)
  const turnAgentMessages = Object.create(null)
  let goalInputs = {}
  let savedGoalCompletions = {}
  let goalCompletions = {}
  const announcedGoalCompletions = new Map()

  // 模型用量与工具历史来自两个独立通道。标题单独发布，避免补齐用量时重建聊天事件窗口。
  function refreshModelCalls(ids) {
    const previous = headers.getSnapshot()
    let next
    for (const id of ids) {
      const calls = modelCalls.getSnapshot().get(id)
      const turn = calls && transcript.getTurn(id)
      const old = previous.get(id)
      const updated = turn && modelCallHeaders(calls, turn, old, cancelledToolCalls.get(id), turnAgentMessages[id]?.sent)
      if (updated === old) continue
      next ??= new Map(previous)
      if (updated) next.set(id, updated)
      else next.delete(id)
    }
    if (next) headers.set(next)
  }

  function updateModelCalls(changes) {
    // 统计面板与聊天标题共用同一份调用序列。翻页只更新标题，不触发会话诊断。
    const next = new Map(modelCalls.getSnapshot())
    for (const [id, suffix] of Object.entries(changes)) {
      if (!suffix?.length) next.delete(id)
      else {
        const from = suffix[0].index
        const prefix = next.get(id)?.slice(0, from) ?? []
        next.set(id, prefix.concat(suffix))
      }
    }
    if (Object.keys(changes).length) modelCalls.set(next)
    refreshModelCalls(new Set([...Object.keys(changes), ...pendingRolloutTurns]))
  }

  function updateCancelledToolCalls(calls) {
    if (!calls) return
    const next = Map.groupBy(calls, call => call.turnId)
    for (const id of new Set([...cancelledToolCalls.keys(), ...next.keys()])) {
      const known = cancelledToolCalls.get(id)
      if (JSON.stringify(known) === JSON.stringify(next.get(id))) next.set(id, known)
      else if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
    cancelledToolCalls = next
  }

  function updateTurnValues(saved, changes) {
    const updates = changes ? Object.entries(changes) : Object.keys(saved).map(id => [id, null])
    for (const [id, value] of updates) {
      if (saved[id] === (value ?? undefined)) continue
      if (value === null) delete saved[id]
      else saved[id] = value
      if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
  }

  function updateGoalHistory(inputs = goalInputs, savedCompletions = savedGoalCompletions) {
    const completions = { ...Object.fromEntries(announcedGoalCompletions), ...savedCompletions }
    for (const id of new Set([...Object.keys(goalInputs), ...Object.keys(inputs), ...Object.keys(goalCompletions), ...Object.keys(completions)])) {
      if (JSON.stringify(goalInputs[id]) === JSON.stringify(inputs[id])
        && goalCompletions[id]?.timeUsedSeconds === completions[id]?.timeUsedSeconds) continue
      if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
    goalInputs = inputs
    savedGoalCompletions = savedCompletions
    goalCompletions = completions
  }

  function publishRolloutTurns() {
    if (!pendingRolloutTurns.size) return
    // 补充事实可先于事件更新。投影失败时保留受影响轮次，重连仍会重新投影。
    for (const id of pendingRolloutTurns) {
      const turn = transcript.getTurn(id)
      if (turn) renderTurn(turn)
    }
    publish()
    pendingRolloutTurns.clear()
  }

  function publishGoalCompletion(goal, turnId) {
    const completion = goalCompletion(goal)
    if (!completion) return
    // 重连的目标快照没有轮次 ID。只在完成时间落入一个确定的轮次时补齐。
    if (turnId == null && Number.isFinite(goal.updatedAt)) {
      const matching = [...rowsById.values()].filter(({ id }) => {
        const { startedAt, completedAt } = transcript.getTurn(id)
        return Number.isFinite(startedAt) && Number.isFinite(completedAt)
          && startedAt <= goal.updatedAt && goal.updatedAt <= completedAt
      })
      if (matching.length === 1) turnId = matching[0].id
    }
    if (turnId == null || announcedGoalCompletions.get(turnId)?.timeUsedSeconds === completion.timeUsedSeconds) return
    announcedGoalCompletions.set(turnId, completion)
    updateGoalHistory()
    publishRolloutTurns()
  }

  return {
    get options() { return { cancelledToolCalls, turnWorkingDirectories, turnImageViews, turnAgentMessages, goalInputs, goalCompletions } },
    refreshModelCalls,
    forget(id) {
      pendingRolloutTurns.delete(id)
      refreshModelCalls([id])
    },
    publishGoalCompletion,
    update(frame) {
      updateCancelledToolCalls(frame.cancelledToolCalls)
      if (frame.turnAgentMessages) updateTurnValues(turnAgentMessages, frame.turnAgentMessages)
      if (frame.turnModelCalls || frame.cancelledToolCalls || frame.turnAgentMessages) updateModelCalls(frame.turnModelCalls ?? {})
      if (frame.turnWorkingDirectories) updateTurnValues(turnWorkingDirectories, frame.turnWorkingDirectories)
      if (frame.turnImageViews) updateTurnValues(turnImageViews, frame.turnImageViews)
      if (frame.goalInputs || frame.goalCompletions) updateGoalHistory(frame.goalInputs, frame.goalCompletions)
      publishRolloutTurns()
    },
    reset() {
      modelCalls.set(new Map())
      headers.set(new Map())
      updateCancelledToolCalls([])
      updateTurnValues(turnWorkingDirectories)
      updateTurnValues(turnImageViews)
      updateTurnValues(turnAgentMessages)
      updateGoalHistory({}, {})
      publishRolloutTurns()
    },
  }
}
