import { contentBlocks } from './content.js'

/** 按会话重建实时和重放共用的 DSH 投影，不把订阅额度或累计用量当成窗口占用。 */
export function acpProjections(snapshot, attachments) {
  return createAcpProjections()(snapshot, attachments, 0)
}

/** 顺序消费已校验的新条目，避免每个文字分片重新扫描所有计划和用量更新。 */
export function createAcpProjections() {
  const plans = new Map()
  let contextPressure
  let goal
  let usage
  let goalRevision = 0
  return ({ queue = [], log, capabilities }, attachments, from) => {
    for (let index = from; index < log.length; index++) {
      const entry = log[index]
      const update = entry.update
      if (entry.usage) usage = entry.usage
      if (!update || update.childSessionId) continue
      const air = update._meta?.jetbrains?.air
      switch (update.sessionUpdate) {
        case 'session_status': {
          const window = update.context_window
          if (window?.context_tokens >= 0 && window.context_window_size > 0) {
            contextPressure = { pressureTokens: window.context_tokens, contextWindow: window.context_window_size }
          }
          break
        }
        case 'usage_update':
          if (update.used >= 0 && update.size > 0) contextPressure = { pressureTokens: update.used, contextWindow: update.size }
          break
        case 'turn_completed':
          if (update.usage) usage = update.usage
          break
        case 'tool_call_update':
          if (capabilities?.agentHost && update.todos) {
            const previous = update.merge ? plans.get('plan') ?? [] : []
            const tasks = new Map(previous.map(row => [row.id, row]))
            for (const row of update.todos) tasks.set(row.id, row)
            plans.set('plan', [...tasks.values()].filter(row => row.status !== 'cancelled'))
          }
          break
        case 'plan':
          plans.set('plan', update.entries)
          break
        case 'plan_update':
          if (update.plan?.type === 'items') plans.set(update.plan.planId, update.plan.entries)
          break
        case 'plan_removed':
          plans.delete(update.planId)
          break
        case 'goal_updated':
          goalRevision++
          goal = update.status === 'cleared' ? null : {
            objective: update.objective, status: update.status?.endsWith('paused') ? 'paused'
              : update.status === 'budget_limited' ? 'budgetLimited' : update.status,
            createdAt: update.goal_id, tokensUsed: update.tokens_used, tokenBudget: update.token_budget,
          }
          break
        case 'session_info_update':
          if (air && Object.hasOwn(air, 'goal')) { goal = air.goal; goalRevision++ }
          break
      }
    }
    const inbox = { 'next-step': [], 'next-turn': queue.map(entry => ({
      id: entry.itemId ?? entry.requestId, role: 'user', content: contentBlocks(entry, 'queue:' + entry.requestId, attachments),
      source: { kind: 'user', rpcId: entry.requestId },
    })) }
    const todos = [...plans.values()].flat().filter(item => item?.content).map(({ content, status }) => ({ content, status }))
    const phase = ['blocked', 'limited', 'budgetLimited'].includes(goal?.status) ? 'blocked' : goal?.status
    return { todos: todos.length ? todos : undefined, inbox, contextPressure, usage, goal, goalRevision,
      goalState: goal ? { goal: { id: String(goal.createdAt ?? goal.objective), revision: goalRevision, objective: goal.objective, phase } } : null }
  }
}
