import { combineUsage } from '../../shared/token-usage.js'
import { weeklyTotal } from './weekly-usage.js'

// 同一 Agent 可跨多轮工作。会话详情只列它自身一次，不能再把下级的合计计入该行。
function agentTotals(rows) {
  const byId = new Map()
  for (const row of rows) {
    const old = byId.get(row.id)
    if (!old) {
      byId.set(row.id, row)
      continue
    }
    byId.set(row.id, {
      id: row.id, name: row.name, models: [...new Set([...(old.models ?? []), ...(row.models ?? [])])],
      calls: (old.calls ?? 0) + (row.calls ?? 0), usage: combineUsage(old.usage, row.usage),
      weekly: old.weekly != null && row.weekly != null ? old.weekly + row.weekly : undefined,
      incomplete: old.incomplete || row.incomplete,
    })
  }
  return [...byId.values()]
}

function includeAgents(stats, usage, weekly, rows, unassigned = false) {
  const self = { usage, weekly, calls: stats.calls }
  let calls = stats.calls ?? 0
  let subagentWeekly = 0
  let incomplete = unassigned || !usage || weekly == null
  for (const row of rows) {
    usage = combineUsage(usage, row.usage)
    calls += row.calls ?? 0
    if (row.incomplete || row.weekly == null) incomplete = true
    else subagentWeekly += row.weekly
  }
  return { ...stats, self, agents: rows, usage, calls, incomplete,
    weekly: incomplete ? undefined : weekly + subagentWeekly, subagentWeekly: incomplete ? undefined : subagentWeekly }
}

/** 保留独立的原生投影用于增量核对和计时。子代理摘要整批替换，重连和重复通知不会叠加。 */
export function includeSubagentUsage(stats, usage, rows) {
  if (!stats || !rows?.length) return stats
  const grouped = Map.groupBy(rows, row => row.turnId)
  const overall = includeAgents(stats, usage, weeklyTotal(stats, usage), agentTotals(rows))
  overall.byTurn = new Map(stats.byTurn)
  // 不能确认归属时，会话合计仍可使用已知消耗，单轮只给出能核实的部分。
  const unassigned = grouped.has(undefined)
  for (const [id, turn] of stats.byTurn) {
    const children = grouped.get(id)
    if (children || unassigned) {
      overall.byTurn.set(id, includeAgents(turn, turn.usage, turn.weekly, children ?? [], unassigned))
    }
  }
  return overall
}
