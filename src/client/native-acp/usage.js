import { updateCodexStats } from '../native-dsh/rollout-projection.js'
import { acpTurnEnded } from '../../shared/acp-history.js'
import { equivalentTokens } from '../../shared/equivalent-tokens.js'
import { antigravityCost, antigravityPrices } from '../../shared/antigravity-pricing.js'
import { fiveHourMinutes, weeklyMinutes, liveQuotaWindows } from '../../shared/account-quota.js'

/** API 标价只取原生调用。继承轮次单独查看时仍显示价格，但不能再算入分支合计。 */
export function antigravityApiCost(calls, session = false) {
  if (!calls?.length) return
  const inherited = calls.every(call => call.inherited === true)
  let value = 0, priced = 0, partial = false, branch = false
  for (const call of calls) {
    if (typeof call.inherited === 'boolean') branch = true
    if (call.inherited && (session || !inherited)) continue
    const cost = call.usage?.cacheReadTokens != null && !call.compaction
      ? antigravityCost(call.model, call.time, equivalentTokens(call.usage)) : undefined
    if (session && call.inherited === null) return
    if (cost == null) {
      partial = true
      continue
    }
    value += cost
    priced++
  }
  if (priced) return { value, partial, inherited, branch: branch && !inherited }
}

/** 正式估算要求合计可核对。暂估只分摊同池本窗有定价的新增调用，缺项注明范围。 */
export function estimateAntigravityUsage(calls, quota, partial = false) {
  if (!calls?.length || !quota?.rates?.length || quota.staleUntil) return []
  const windows = liveQuotaWindows(quota.windows, Date.now())
  const estimates = []
  for (const minutes of [fiveHourMinutes, weeklyMinutes]) {
    let total, incomplete = partial
    for (const call of calls) {
      if (call.inherited) continue
      if (call.inherited === null) return []
      const rate = quota.rates.find(row => row.minutes === minutes && row.model === call.model)
      // 另一池可能没有本机分母，不能把它误作未知模型并报出单池合计。
      if (!rate && antigravityPrices.has(call.model)) {
        total = undefined
        break
      }
      const at = call.completedAt ?? call.time
      // 暂估的分子和分母必须在同一个余额快照内，不能把窗口外历史和刚到的回复一起除。
      if (call.compaction || call.usage?.cacheReadTokens == null || !rate
        || !(at >= rate.since) || rate.provisional && !(at <= rate.until)) {
        incomplete = true
        continue
      }
      const window = windows.find(w => w.minutes === minutes && w.key === rate.key)
      if (!window || total && total.key !== rate.key) {
        total = undefined
        break
      }
      total ??= { key: rate.key, minutes, group: window.group, value: 0, branch: call.inherited === false,
        ...(rate.provisional && { provisional: true, partial: rate.partial }) }
      total.value += equivalentTokens(call.usage) * rate.rate
    }
    if (total && (!incomplete || total.provisional)) estimates.push(incomplete ? { ...total, partial: true } : total)
  }
  return estimates
}

function count(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
  if (Number.isSafeInteger(value) && value >= 0) return value
}

// ACP 适配器的输入有两种口径。Claude 和 agy 日志单列缓存，另一些来源的输入已经包含缓存。
// 优先以总量核对。缺少缓存读数时不能显示 0% 命中率。
function normalize(raw, separate = false) {
  if (!raw) return
  const input = count(raw.inputTokens ?? raw.input_tokens)
  const outputTokens = count(raw.outputTokens ?? raw.output_tokens)
  if (input == null || outputTokens == null) return
  const read = count(raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens ?? raw.cached_input_tokens)
  const write = count(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cacheCreationTokens ?? raw.cache_creation_input_tokens ?? raw.cache_write_input_tokens)
  const cached = (read ?? 0) + (write ?? 0)
  const reported = count(raw.totalTokens ?? raw.total_tokens)
  const reasoningTokens = count(raw.thoughtTokens ?? raw.reasoningTokens ?? raw.reasoning_tokens)
  const totalTokens = reported ?? input + outputTokens + (separate || raw.cache_read_input_tokens != null ? cached : 0)
  const uncachedInputTokens = totalTokens - outputTokens - cached
  if (uncachedInputTokens < 0 || (uncachedInputTokens !== input && uncachedInputTokens + cached !== input)) return
  return { totalTokens, uncachedInputTokens, outputTokens, ...(read != null && { cacheReadTokens: read }),
    ...(write != null && { cacheWriteTokens: write }), ...(reasoningTokens <= outputTokens && { reasoningTokens }) }
}

// 可选项只在两份记录都提供时合并。累计计数器重置后不能把负差值记入当前轮。
function combine(left, right, sign = 1) {
  if (!left || !right) return left ?? right
  const result = {}
  for (const [key, value] of Object.entries(left)) {
    if (right[key] == null) continue
    const next = value + sign * right[key]
    if (next < 0) return
    result[key] = next
  }
  result.uncachedInputTokens = result.totalTokens - result.outputTokens - (result.cacheReadTokens ?? 0) - (result.cacheWriteTokens ?? 0)
  if (result.uncachedInputTokens >= 0) return result
}

function projectCalls(agyCalls, entries) {
  const calls = new Map()
  if (!agyCalls) return calls
  const messages = new Map()
  const replies = new Map()
  let turnId
  for (const { event: { type, data } } of entries) {
    if (type === 'turn/start') turnId = data.codexTurnId
    else if (type === 'assistant/message' && data.acpPosition != null) {
      messages.set(data.acpPosition, data.message.id)
      replies.set(turnId, data.acpPosition)
    } else if (type === 'tool/call' || type === 'compaction/end') replies.delete(turnId)
  }
  for (const [id, rows] of Object.entries(agyCalls)) {
    let previous
    calls.set(id, rows.map((row, index) => {
      const usage = normalize(row.usage, true)
      const input = usage && usage.totalTokens - usage.outputTokens
      const inputDelta = input != null && previous != null ? input - previous : undefined
      previous = row.compaction ? undefined : input
      return { index, time: row.time, usage, inputDelta, messageId: messages.get(row.messagePosition),
        step: row.step, completedAt: row.completedAt, callMs: row.callMs, toolCount: row.toolCount, inherited: row.inherited,
        ...(!row.tools?.length && row.messagePosition != null && replies.get(id) === row.messagePosition && { finalReply: true }),
        ...(row.model && { model: row.model }),
        tools: row.tools?.map(key => ({ id: 'acp:' + id + ':' + key })), ...(row.compaction && { compaction: {} }) }
    }))
  }
  return calls
}

// 原生调用可能在首帧之后补齐。只有同一轮的记录能更正启动配置，不能借用当前选择器的值。
function turnEnvironment(row, cwd, native, agy) {
  const environment = { ...row.start.environment, ...row.environment }
  if (cwd) environment.cwd = cwd
  const models = agy && [...new Set(agy.map(call => call.model).filter(Boolean))]
  const model = native?.model ?? (models?.length ? models.join(', ') : row.model)
  if (model) {
    if (environment.model && model !== environment.model) delete environment.effort
    environment.model = model
  }
  if (Object.keys(environment).length) return environment
}

/** 轮次边界沿用聊天的根输入索引。只在有新的计量、轮次或历史替换时更新统计，忽略文字流分片。 */
export function createAcpUsage() {
  const readings = []
  let result = {}
  let previousCalls
  let previousMetrics
  let previousStatus
  let next = 0
  let current
  let cumulative
  let through = -1
  let lastModel
  let pressure
  let resetAt = -1
  return ({ log, capabilities, agyCalls, configOptions, info, grokMetrics, status }, from, turns, entries) => {
    let changed = previousCalls !== agyCalls || previousMetrics !== grokMetrics || previousStatus !== status
    // 原生历史位置可能在轮次结束后才补全，按落盘后的运行 ID 关联迟到计量。
    if (capabilities?.agentHost && current && current.start !== log[turns[current.index].start]) {
      current.start = log[turns[current.index].start]
      changed = true
    }
    const showDetails = capabilities?.agentHost || capabilities?.opencode || capabilities?.grok || capabilities?.antigravity
    const model = configOptions?.find(option => option.category === 'model')?.currentValue
    if (model && lastModel && model !== lastModel) {
      pressure = undefined
      resetAt = from - 1
      changed = true
    }
    lastModel = model ?? lastModel
    for (let i = from; i < log.length; i++) {
      const entry = log[i]
      const update = entry.update
      if (update?.childSessionId) continue
      if (turns[next]?.start === i) {
        const { index } = turns[next++]
        if (entry.kind === 'shell') {
          current = undefined
          continue
        }
        current = { start: entry, index, base: through === index - 1 ? cumulative : undefined }
        readings.push(current)
        changed = true
      }
      const kind = update?.sessionUpdate
      const window = kind === 'session_status' && update.context_window
      const used = count(window ? window.context_tokens : kind === 'usage_update' ? update.used : undefined)
      const size = count(window ? window.context_window_size : update?.size)
      if (used != null && size > 0) {
        pressure = { pressureTokens: used, contextWindow: size }
        changed = true
      } else if (kind === 'model_changed' || kind === 'auto_compact_completed'
        || kind === 'compaction_update' && update.status === 'completed') {
        pressure = undefined
        resetAt = i
        changed = true
      }
      if (kind === 'session_status' && update.usage) {
        const total = normalize(update.usage)
        if (total) {
          cumulative = total
          through = current?.index ?? -1
          if (current?.base) current.delta = combine(total, current.base, -1)
          changed = true
        }
      }
      if (!current) continue
      if (showDetails && (kind === 'user_message_chunk' || kind === 'user_message'
        || kind === 'agent_message_chunk' || kind === 'agent_message' || kind === 'agent_thought_chunk')) {
        const id = update._meta?.modelId
        if (!current.model && typeof id === 'string' && id) {
          current.model = id
          changed = true
        }
      }
      if (!acpTurnEnded(entry)) continue
      const raw = entry.usage ?? update?.usage ?? update?._meta?.quota?.token_count
      const usage = normalize(raw, capabilities?.claude)
      if (usage) current.usage = usage
      if (capabilities?.grok) {
        current.calls = count(raw?.modelCalls) ?? current.calls
        current.durationMs = count(update?.elapsed_ms) ?? current.durationMs
      }
      if (capabilities?.agentHost) current.durationMs = count(update?.durationMs) ?? current.durationMs
      if (capabilities?.opencode) {
        // 历史的 idle 与实时 execution 终态都按实际模型步骤结算。网页配置可能在别处已被切换。
        const result = update ?? entry
        current.calls = count(result.modelCalls) ?? current.calls
        current.ttftMs = count(result.ttftMs) ?? current.ttftMs
        current.durationMs = count(result.durationMs) ?? current.durationMs
        current.environment = result.environment ?? current.environment
      }
      // load 时的接收时间不是原轮次的起止时间。Agent Host 历史带原生 run.start/end。
      if (entry.kind === 'done' && (!entry.replay && !current.start.replay || capabilities?.agentHost)
        && entry.time >= current.start.time) current.durationMs ??= entry.time - current.start.time
      changed = true
    }
    if (!changed) return result
    previousCalls = agyCalls
    previousMetrics = grokMetrics
    previousStatus = status
    const calls = projectCalls(agyCalls, entries)
    const environments = new Map()
    const updates = {}
    let total = cumulative
    let latestInput
    let partial = false
    for (const row of readings) {
      const id = String(row.index + 1)
      const details = calls.get(id)
      const last = details?.at(-1)
      // 最后一次工具调用可能已经落盘但最终答复还没有。整轮回执优先于残缺的日志前缀。
      const complete = details?.length && details.every(call => call.usage) && (!row.usage || last.finalReply)
      const usage = complete ? details.reduce((sum, call) => combine(sum, call.usage), undefined) : row.usage ?? row.delta
      const key = capabilities?.grok ? turns[row.index].promptIndex : row.start.nativeTurn
      const native = grokMetrics?.[key]
      const agy = agyCalls?.[id]
      const ended = status === 'idle' || turns[row.index].ended
      // 终端回放的时间只精确到秒。用同一输入的首个请求与最终回答核对原生起止，
      // 不把仍在等待工具或子任务的中间回答算作整轮结束。
      const start = agy?.[0]?.startedAt
      const end = agy?.at(-1)?.completedAt
      const measured = ended && last?.finalReply && end >= start
      const durationMs = row.durationMs ?? (measured ? end - start : undefined)
      const ttftMs = native?.ttftMs ?? agy?.[0]?.ttftMs ?? row.ttftMs
      updates[id] = { calls: details?.length ?? native?.calls ?? row.calls, durationMs, usage,
        ...(ended && last?.finalReply && last.step != null && { replyStep: last.step }),
        ...(ttftMs != null && { ttftMs }) }
      if (showDetails && ended) {
        const environment = turnEnvironment(row, info?.cwd, native, agy)
        if (environment) environments.set(id, environment)
      }
      if (row.index > through) {
        if (usage) total = combine(total, usage)
        else partial = true
      }
      if (last) {
        // 同一轮可能跨过压缩。只允许锚在压缩或模型切换之后的回答恢复最近输入。
        const anchor = agyCalls[id].at(-1).messagePosition ?? turns[row.index].start
        latestInput = !last.compaction && last.usage && anchor > resetAt
          ? last.usage.totalTokens - last.usage.outputTokens : undefined
      }
    }
    const stats = updateCodexStats(undefined, updates)
    if (stats) {
      stats.partial = partial
      stats.latestInput = pressure ? undefined : latestInput
    }
    result = { codexStats: stats, acpCalls: calls, contextPressure: pressure, codexTurnEnvironments: environments,
      tokenUsage: total?.cacheReadTokens != null ? { cacheWriteTokens: 0, ...total } : total }
    return result
  }
}
