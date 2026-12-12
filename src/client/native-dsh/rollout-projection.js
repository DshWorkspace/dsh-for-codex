import { goalCompletion } from '../../shared/goal-completion.js'

/** 每个会话只为受补充记录影响的已加载轮次重新投影。历史替换和重连共用失效逻辑。 */
export function createRolloutProjection(rowsById, transcript, renderTurn, publish) {
  const pendingRolloutTurns = new Set()
  let cancelledToolCalls = new Map()
  const turnWorkingDirectories = Object.create(null)
  let goalInputs = {}
  let savedGoalCompletions = {}
  let goalCompletions = {}
  const announcedGoalCompletions = new Map()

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

  function updateTurnDirectories(directories) {
    const updates = directories ? Object.entries(directories) : Object.keys(turnWorkingDirectories).map(id => [id, null])
    for (const [id, cwd] of updates) {
      if (turnWorkingDirectories[id] === (cwd ?? undefined)) continue
      if (cwd === null) delete turnWorkingDirectories[id]
      else turnWorkingDirectories[id] = cwd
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
    get options() { return { cancelledToolCalls, turnWorkingDirectories, goalInputs, goalCompletions } },
    forget(id) { pendingRolloutTurns.delete(id) },
    publishGoalCompletion,
    update(frame) {
      updateCancelledToolCalls(frame.cancelledToolCalls)
      if (frame.turnWorkingDirectories) updateTurnDirectories(frame.turnWorkingDirectories)
      if (frame.goalInputs || frame.goalCompletions) updateGoalHistory(frame.goalInputs, frame.goalCompletions)
      publishRolloutTurns()
    },
    reset() {
      updateCancelledToolCalls([])
      updateTurnDirectories()
      updateGoalHistory({}, {})
      publishRolloutTurns()
    },
  }
}
