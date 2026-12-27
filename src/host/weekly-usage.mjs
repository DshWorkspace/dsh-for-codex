import { release } from 'node:os'
import { weeklyMinutes } from '../shared/account-quota.js'
import { equivalentTokens } from '../shared/equivalent-tokens.js'
import { tokenUsage } from './rollout-usage.mjs'

const wsl = process.platform === 'linux' && /microsoft/i.test(release())
const resumeSince = Date.parse('2026-10-21T01:10:02.505Z')
const businessFastOfferEnd = Date.parse('2027-01-01T00:00:00-08:00')
const astra = 'gpt-6.2-astra'
const sol = 'gpt-6.2-sol'
// 和 CodexLimitationOverlay 共用口径。6.3 Astra 的订阅可用量约为同价 6.2 的三倍。
const prices = new Map([[astra, 8], ['gpt-6.3-astra', 8 / 3], [sol, 2]])

// 校准与子代理统计都只检查行首的结构化类型，避免解码工具输出和图片正文。
export const weeklyRecords = /"(?:session_meta|thread_settings_applied|turn_context|token_usage_record|token_count|compacted|context_compacted|task_started|turn_started|task_complete|turn_complete|turn_aborted|thread_rolled_back|user_message|UserMessage)"/

function matches(usage, last) {
  return usage && last && usage.totalTokens === last.total_tokens && usage.outputTokens === last.output_tokens
    && usage.totalTokens - usage.outputTokens === last.input_tokens && usage.cacheReadTokens === last.cached_input_tokens
}

// 套餐内额度按 https://learn.chatgpt.com/docs/pricing#speed-multipliers 折算。
// 未记录速度的旧日志沿用标准档。明确出现但费率未知的档位不能参与估值和校准。
function speedMultiplier(model, tier, plan, time) {
  if (tier == null || tier === 'default' || tier === 'standard') return 1
  if (tier === 'priority' || tier === 'fast') {
    // Codex 的 Business 标准和 Premium 席位分别上报这两个套餐 ID。
    if ((plan === 'team' || plan === 'self_serve_business_prolite') && time < businessFastOfferEnd) return 1
    return 2
  }
  if (tier === 'ultrafast' && (model === astra || model === sol)) return 6
}

function modelWeight(model, tokens, { tier, time }, plan) {
  const price = prices.get(model)
  const speed = speedMultiplier(model, tier, plan, time)
  return { family: model === sol ? 1 : 0, weight: price && speed && tokens * price * speed / 1e6 }
}

/** 日志里的套餐随 token_count 上报。只有前台传入 owner，能借用上次套餐并通过 emit 返回的函数撤回。
 * 后台校准只消费已配对的快照，缺失快照仍会中断采样。 */
export function createWeeklyReader(emit, isWsl = wsl) {
  let account, threadId, resume, turn, completed, pending, lastTotal, lastQuota
  const revocations = []
  const contexts = new Map()
  const tiers = new Map()

  function previousQuota({ owner, time }) {
    if (owner && lastQuota?.time <= time && (lastQuota.reset == null || lastQuota.reset * 1000 > time)) return lastQuota
  }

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
    // 快照到达后，只有明确缺少额度的压缩响应还可以保留暂估。
    const fallback = compacted && value.type === 'token_count' && limits == null ? previousQuota(response) : undefined
    if ((!confirmed && !fallback) || !usage || !id || !Number.isFinite(time)) {
      response.revoke?.()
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
    const pricing = modelWeight(model, tokens, response, plan ?? fallback?.plan)
    if (!(pricing.weight > 0)) response.revoke?.()
    const revoke = emit({ account, time, id, plan, used: window?.used_percent, reset: window?.resets_at,
      ...pricing }, owner, fallback)
    if (fallback && typeof revoke === 'function') revocations.push(revoke)
  }

  function consume({ type, payload: value, timestamp }, owner) {
    if (!value) return
    if (type === 'session_meta') {
      pending?.revoke?.()
      completed = turn = pending = lastTotal = lastQuota = undefined
      revocations.length = 0
      contexts.clear()
      tiers.clear()
      threadId = value.id
      account = value.creator_account_id
      resume = isWsl && value.originator === 'codex-tui' && !value.forked_from_id
        && !value.parent_thread_id && !value.source?.subagent
    } else if (type === 'turn_context') {
      if (value.turn_id) contexts.set(value.turn_id, { model: value.model, effort: value.effort })
    } else if (type === 'token_usage_record') {
      if (pending) snapshot({})
      const usage = tokenUsage(value.usage)
      // 分支或子代理日志可能混有父线程的设置。按响应所属线程锁定档位，不能等到快照到达时再取。
      pending = { owner, time: Date.parse(timestamp), id: value.response_id, turnId: value.turn_id,
        tier: value.service_tier ?? tiers.get(value.thread_id ?? threadId),
        model: value.model, usage: usage?.totalTokens === value.usage?.total_tokens ? usage : undefined }
    } else if (type === 'compacted' || type === 'event_msg' && value.type === 'context_compacted') {
      if (pending) pending.compacted = !value.compaction_response_id || value.compaction_response_id === pending.id
      completed = undefined
      if (turn) turn.last = undefined
    } else if (type === 'event_msg') {
      if (value.type === 'thread_settings_applied') {
        const tier = value.thread_settings?.service_tier
        if (tier !== undefined) tiers.set(value.thread_id ?? threadId, tier)
        return
      }
      if (value.type === 'token_count') return snapshot(value, timestamp)
      if (value.type === 'turn_aborted' || value.type === 'thread_rolled_back') {
        if (pending) snapshot({})
        completed = turn = undefined
        return
      }
      if (pending && (value.type === 'task_complete' || value.type === 'turn_complete')
        && (!value.turn_id || value.turn_id === pending.turnId)) {
        // 轮次结束后不再暂估，仍允许迟到的真实快照与原响应配对。
        pending.revoke?.()
        pending.revoke = undefined
        pending.ended = true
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

  // 工具可能执行数分钟才写入 token_count。只暂估本批末尾仍在等待的响应，
  // 不提前推进续聊状态。快照确认时按真实套餐和续聊修正覆盖同一次调用。
  consume.estimatePending = () => {
    if (!pending?.usage || pending.revoke || pending.ended) return
    const fallback = previousQuota(pending)
    if (!fallback) return
    const { model, turnId, usage, owner } = pending
    const pricing = modelWeight(model || contexts.get(turnId)?.model, equivalentTokens(usage), pending, fallback.plan)
    if (pricing.weight > 0) pending.revoke = emit(pricing, owner, fallback)
  }
  return consume
}
