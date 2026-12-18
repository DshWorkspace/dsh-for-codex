import { release } from 'node:os'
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

/** 日志里的套餐随 token_count 上报。同一会话换套餐时，每个响应只认紧随其后的快照。
 * 后台校准和会话增量扫描共用此读取器，owner 仅用于将结果交还给当前轮次。 */
export function createWeeklyReader(emit, isWsl = wsl) {
  let account, resume, turn, completed, pending, lastTotal
  const contexts = new Map()

  function snapshot(value, timestamp) {
    const response = pending
    pending = undefined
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
    const limits = value.rate_limits
    const window = [limits?.primary, limits?.secondary].find(w => w?.window_minutes === 10080)
    const plan = limits?.plan_type
    const same = matches(usage, value.info?.last_token_usage)
    const context = contexts.get(turnId)
    const model = response.model || context?.model
    const effort = context?.effort
    // 压缩后 last 是重估的上下文。此时只取快照里的套餐和窗口，用量始终取响应本身。
    const known = account && plan && plan !== 'unknown' && (limits.limit_id == null || limits.limit_id === 'codex')
      && Number.isFinite(window?.used_percent) && (same || compacted)
    if (!known || !usage || !id || !Number.isFinite(time)) {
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
    emit({ account, time, id, plan, used: window.used_percent, reset: window.resets_at,
      family: model === sol ? 1 : 0, weight: price && tokens * price / 1e6 }, owner)
  }

  return function consume({ type, payload: value, timestamp }, owner) {
    if (!value) return
    if (type === 'session_meta') {
      completed = turn = pending = lastTotal = undefined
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
      if (pending) pending.compacted = true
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
