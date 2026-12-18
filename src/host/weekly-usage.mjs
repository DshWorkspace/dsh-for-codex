import { release } from 'node:os'
import { weeklyMinutes } from '../shared/account-quota.js'
import { equivalentTokens } from '../shared/equivalent-tokens.js'
import { tokenUsage } from './rollout-usage.mjs'

const wsl = process.platform === 'linux' && /microsoft/i.test(release())
const resumeSince = Date.parse('2026-10-21T01:10:02.505Z')
const astra = 'gpt-6.2-astra'
const sol = 'gpt-6.2-sol'
// 和 CodexLimitationOverlay 共用口径。6.3 Astra 的订阅可用量约为同价 6.2 的三倍。
const prices = new Map([[astra, 8], ['gpt-6.3-astra', 8 / 3], [sol, 2]])

function matches(usage, last) {
  return usage && last && usage.totalTokens === last.total_tokens && usage.outputTokens === last.output_tokens
    && usage.totalTokens - usage.outputTokens === last.input_tokens && usage.cacheReadTokens === last.cached_input_tokens
}

/** 日志里的套餐随 token_count 上报。只有前台传入 owner，能暂估缺少快照的压缩响应。
 * 此时 emit 可返回撤回函数，下一次上报套餐时核实。后台始终把缺失快照视为采样中断。 */
export function createWeeklyReader(emit, isWsl = wsl) {
  let account, resume, turn, completed, pending, lastTotal, lastQuota
  const revocations = []
  const contexts = new Map()

  function snapshot(value, timestamp) {
    const response = pending
    pending = undefined
    const limits = value.rate_limits
    const window = [limits?.primary, limits?.secondary].find(w => w?.window_minutes === weeklyMinutes)
    const codex = limits?.limit_id == null || limits.limit_id === 'codex'
    const plan = codex && limits?.plan_type !== 'unknown' ? limits?.plan_type : undefined
    const known = account && plan && Number.isFinite(window?.used_percent)
    // 套餐更新也可能单独上报，不要求同时收到模型响应。
    if (plan) {
      if (plan !== lastQuota?.plan) for (const revoke of revocations) revoke()
      revocations.length = 0
      lastQuota = known ? { account, plan, time: response?.time ?? Date.parse(timestamp),
        used: window.used_percent, reset: window.resets_at } : undefined
    }
    const total = value.info?.total_token_usage?.total_tokens
    const changed = total > 0 && total !== lastTotal
    if (total != null) lastTotal = total
    if (!response) {
      // 只有累计快照的旧响应也占用了额度。不能把这一段的下降全部归给其余已知调用。
      if (changed && value.info.last_token_usage?.input_tokens > 0) {
        completed = turn = undefined
        emit({ account, time: Date.parse(timestamp) })
      }
      return
    }
    const { owner, id, time, usage, turnId, compacted } = response
    const same = matches(usage, value.info?.last_token_usage)
    const context = contexts.get(turnId)
    const model = response.model || context?.model
    const effort = context?.effort
    // 压缩后 last 是重估的上下文。此时只取快照里的套餐和窗口，用量始终取响应本身。
    const confirmed = known && (same || compacted)
    // 只有实际收到空额度的 token_count 才能暂估。下一次响应或中止导致配对中断时不能补算。
    const fallback = owner && compacted && value.type === 'token_count' && limits == null && lastQuota?.time <= time
      && (lastQuota.reset == null || lastQuota.reset * 1000 > time) ? lastQuota : undefined
    if ((!confirmed && !fallback) || !usage || !id || !Number.isFinite(time)) {
      completed = turn = undefined
      emit({ account, time, id })
      return
    }
    let tokens = equivalentTokens(usage)
    const input = usage.totalTokens - usage.outputTokens
    // 续聊优惠只在已验证的 6.2 模型上估算，修正本轮首响应的历史输入，不改动原始用量。
    if (resume && turn && turn.id === turnId && turn.user && same && plan === 'pro') {
      if (!turn.last && completed && completed.id !== turnId && time >= resumeSince
        && (model === astra || model === sol) && completed.model === model
        && effort && completed.effort === effort && completed.input <= input) {
        tokens -= Math.max(0, completed.input - usage.cacheReadTokens) * 0.95
      }
      turn.last = { id: turnId, model, effort, input }
    } else if (turn) turn.last = undefined
    completed = undefined
    const price = prices.get(model)
    const revoke = emit({ account, time, id, plan, used: window?.used_percent, reset: window?.resets_at,
      family: model === sol ? 1 : 0, weight: price && tokens * price / 1e6 }, owner, fallback)
    if (fallback && typeof revoke === 'function') revocations.push(revoke)
  }

  return function consume({ type, payload: value, timestamp }, owner) {
    if (!value) return
    if (type === 'session_meta') {
      completed = turn = pending = lastTotal = lastQuota = undefined
      revocations.length = 0
      contexts.clear()
      account = value.creator_account_id
      resume = isWsl && value.originator === 'codex-tui' && !value.forked_from_id
        && !value.parent_thread_id && !value.source?.subagent
    } else if (type === 'turn_context') {
      if (value.turn_id) contexts.set(value.turn_id, { model: value.model, effort: value.effort })
    } else if (type === 'token_usage_record') {
      if (pending) snapshot({})
      const usage = tokenUsage(value.usage)
      pending = { owner, time: Date.parse(timestamp), id: value.response_id, turnId: value.turn_id,
        model: value.model, usage: usage?.totalTokens === value.usage?.total_tokens ? usage : undefined }
    } else if (type === 'compacted' || type === 'event_msg' && value.type === 'context_compacted') {
      if (pending) pending.compacted = !value.compaction_response_id || value.compaction_response_id === pending.id
      completed = undefined
      if (turn) turn.last = undefined
    } else if (type === 'event_msg') {
      if (value.type === 'token_count') return snapshot(value, timestamp)
      if (value.type === 'turn_aborted' || value.type === 'thread_rolled_back') {
        if (pending) snapshot({})
        completed = turn = undefined
        return
      }
      if (!resume) return
      if (value.type === 'task_started') {
        if (turn) completed = undefined
        turn = { id: value.turn_id }
      } else if (value.type === 'user_message' || value.type === 'item_completed' && value.item?.type === 'UserMessage') {
        if (turn && (!value.turn_id || value.turn_id === turn.id)) turn.user = true
      } else if (value.type === 'task_complete') {
        completed = turn && turn.id === value.turn_id ? turn.last : undefined
        turn = undefined
      }
    }
  }
}
