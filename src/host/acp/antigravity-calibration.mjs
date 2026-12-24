import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { antigravityPrices as prices, antigravityCost } from '../../shared/antigravity-pricing.js'
import { equivalentTokens } from '../../shared/equivalent-tokens.js'
import { fiveHourMinutes, weeklyMinutes } from '../../shared/account-quota.js'
import { lookbackMs } from '../weekly-calibration.mjs'
import { runningSummary } from './antigravity-directory.mjs'
import { antigravityHome, readAntigravityHistory } from './antigravity-history.mjs'

// 旧样本和网页窗口的 key 前缀是列表序号。只有 CLI 的桶 ID 可以跨查询识别额度池。
function bucketId({ key }) {
  return key?.replace(/^\d+:/u, '')
}

function poolOf(window) {
  const match = /^(gemini|3p)-(weekly|5h)$/u.exec(bucketId(window))
  if (match && window.minutes === (match[2] === 'weekly' ? weeklyMinutes : fiveHourMinutes)) return match[1]
}

// 单模型旧样本保留了等价 Token，和新版的逐模型小计可以按相同价格回算。
function intervalCost(sample) {
  const pool = poolOf(sample)
  if (!pool || !Number.isFinite(sample.from)) return
  let cost = 0
  for (const [model, tokens] of Object.entries(sample.tokensByModel ?? { [sample.model]: sample.tokens })) {
    const amount = antigravityCost(model, sample.from, tokens)
    if (prices.get(model)?.pool !== pool || amount == null) return
    cost += amount
  }
  if (cost > 0) return cost
}

// 两个窗口和正式采样共用一次读取。只缓存已结束会话的计量，避免每次刷新都重放一周的正文。
async function recentUsage(home, from, signal, cache) {
  let sessions
  {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    sessions = db.prepare(`SELECT conversation_id, parent_conversation_id, last_modified_time, status,
      not_fully_idle, killed, step_count FROM conversation_summaries`).all()
  }
  const results = []
  const keep = new Set()
  for (const row of sessions) {
    signal.throwIfAborted()
    const modified = Date.parse(row.last_modified_time)
    const running = runningSummary(row)
    if (modified < from && !running) continue
    const id = row.conversation_id
    const prior = cache.get(id)
    if (!running && prior && prior.modified === modified && prior.steps === row.step_count
      && prior.parent === row.parent_conversation_id) {
      keep.add(id)
      results.push(prior)
      continue
    }
    const entry = { modified, running, steps: row.step_count, parent: row.parent_conversation_id, calls: [] }
    results.push(entry)
    if (!/^[\w-]+$/.test(id)) continue
    const history = await readAntigravityHistory(home, id, undefined, signal, true, row.parent_conversation_id || undefined)
      .catch(() => undefined)
    signal.throwIfAborted()
    if (!history?.measurements?.size || history.forkedFromId && history.forkedThrough == null) continue
    entry.complete = history.stepCount === row.step_count
    for (const call of history.measurements.values()) {
      if (call.step <= history.forkedThrough) continue
      const { time, model, usage, compaction } = call
      const tokens = usage && [usage.inputTokens, usage.cachedReadTokens, usage.outputTokens]
        .every(n => Number.isSafeInteger(n) && n >= 0)
        ? equivalentTokens({ uncachedInputTokens: usage.inputTokens, cacheReadTokens: usage.cachedReadTokens,
          outputTokens: usage.outputTokens }) : undefined
      entry.calls.push({ time, model, tokens, compaction, completedAt: call.timing?.completedAt })
    }
    if (!running && entry.complete && entry.calls.every(c => c.compaction || c.completedAt != null && c.tokens != null)) {
      keep.add(id)
      cache.set(id, entry)
    }
  }
  for (const id of cache.keys()) if (!keep.has(id)) cache.delete(id)
  return results
}

// 正式校准仍要求整个区间只涉及一个可核对的会话。暂估中允许的缺项不能进入样本库。
function measuredInterval(sessions, from, to) {
  let owner
  const tokens = new Map()
  for (const entry of sessions) {
    if (entry.running) return
    if (entry.modified < from) continue
    if (!entry.complete) return
    for (const call of entry.calls) {
      if (call.completedAt < from || call.time < from && call.compaction) continue
      if (!(call.time >= from && call.completedAt <= to) || !call.model || call.compaction
        || owner && owner !== entry || call.tokens == null) return
      owner = entry
      tokens.set(call.model, (tokens.get(call.model) ?? 0) + call.tokens)
    }
  }
  if (tokens.size) return Object.fromEntries(tokens)
}

// 当前窗口只使用这次余量快照覆盖的调用。一个调用可能跨过窗口起点，按原生完成时刻计入一次。
function usageWindows(windows, time) {
  const active = new Map()
  for (const [key, matches] of Map.groupBy(windows, bucketId)) {
    const [window] = matches
    const pool = poolOf(window)
    const end = window.resetsAt * 1000
    const from = end - window.minutes * 60_000
    if (!pool || matches.length !== 1 || !(from <= time && time < end) || !Number.isFinite(window.remaining)) continue
    active.set(key, { pool, from, time, used: 100 - window.remaining, cost: 0 })
  }
  return active
}

function windowCosts(active, sessions) {
  for (const entry of sessions) {
    for (const window of active.values()) {
      if (entry.modified < window.from && !entry.running) continue
      if (!entry.complete) window.partial = true
      for (const call of entry.calls) {
        const at = call.completedAt ?? call.time
        if (at < window.from || at > window.time) continue
        const model = prices.get(call.model)
        if (model && model.pool !== window.pool) continue
        const cost = !call.compaction ? antigravityCost(call.model, call.time, call.tokens) : undefined
        if (cost == null || call.completedAt == null) window.partial = true
        if (cost != null && Number.isFinite(at)) window.cost += cost
      }
    }
  }
}

// 连续两次不变才确认端点。重置、反弹、断采或同时有多个组下降均不跨接。
function advance(state, time, windows) {
  const previous = state.last
  state.last = { time, windows }
  if (!previous || time <= previous.time || time - previous.time > 180_000 || !windows.length || previous.windows.length !== windows.length
    || windows.some((w, i) => {
      const old = previous.windows[i]
      return old.key !== w.key || w.key === windows[i - 1]?.key || w.resetsAt !== old.resetsAt || w.remaining > old.remaining
    })) {
    state.anchor = undefined
    return
  }
  if (windows.some((w, i) => previous.windows[i].remaining !== w.remaining)) return
  const anchor = state.anchor
  state.anchor = state.last
  if (!anchor) return
  const index = windows.findIndex((w, i) => w.remaining < anchor.windows[i].remaining)
  if (index < 0 || windows.some((w, i) => i !== index && w.remaining < anchor.windows[i].remaining)) return
  const { key, minutes, resetsAt, remaining } = windows[index]
  // 触底只知道剩余额度耗尽，无法确认最后一次调用实际占用的完整比例。
  if (remaining > 0 && resetsAt > time / 1000 && poolOf(windows[index])) {
    return { from: anchor.time, time, key, minutes, reset: resetsAt, drop: anchor.windows[index].remaining - remaining }
  }
}

function deviation(sample, rate) {
  const delta = sample.drop - sample.cost * rate
  return Math.abs(delta) <= sample.drop * 0.05 ? 0 : Math.sign(delta)
}

// 先用较早区间的中位数拟合每美元的额度百分点，再用较晚区间独立检验。
function verifiedRate(recent) {
  if (recent.length < 8) return
  const fit = Math.floor(recent.length * 0.7)
  const weights = recent.slice(0, fit).map(s => s.drop / s.cost).sort((a, b) => a - b)
  const mid = Math.floor(weights.length / 2)
  const rate = (weights[mid] + weights[weights.length - 1 - mid]) / 2
  const verify = recent.slice(fit)
  if (rate > 0 && Number.isFinite(rate)
    && verify.filter(s => !deviation(s, rate)).length >= verify.length * 0.8) return rate
}

// 失准后仍用最近一次可信比例判断漂移，不能拿刚被异常样本拉动的系数做比较。
function calibratePool(rows, markBoundary) {
  let recent = []
  let rate, trusted, streak = 0
  const start = Math.max(0, rows.findLastIndex(row => row.boundary))
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]
    recent.push(row)
    if (recent.length > 30) recent.shift()
    const direction = trusted ? deviation(row, trusted) : 0
    streak = Math.sign(streak) === direction ? streak + direction : direction
    if (Math.abs(streak) === 3) {
      recent = recent.slice(-3)
      markBoundary?.(recent[0])
      streak = 0
      trusted = undefined
    }
    rate = verifiedRate(recent)
    if (!streak && rate) trusted = rate
  }
  return { rate, since: recent[0]?.from }
}

/** 同池模型共享校准。按原有网页协议发布每个模型的等价 Token 系数，单次和合计使用同一价格表。 */
export function antigravityRates(samples, windows, markBoundary, active = new Map()) {
  const rates = []
  const groups = Map.groupBy(samples, bucketId)
  for (const [bucket, current] of Map.groupBy(windows, bucketId)) {
    const [window] = current
    const pool = poolOf(window)
    if (!pool || current.length !== 1) continue
    const rows = []
    for (const sample of groups.get(bucket) ?? []) {
      const cost = intervalCost(sample)
      if (cost && Number.isFinite(sample.drop) && sample.drop > 0) rows.push({ ...sample, cost })
    }
    const currentWindow = active.get(bucket)
    let boundary = rows.findLast(row => row.boundary)?.from ?? 0
    const verified = calibratePool(rows, row => {
      boundary = row.from
      markBoundary?.(row)
    })
    let { rate, since } = verified
    const provisional = rate == null
    if (provisional) {
      if (!(currentWindow?.cost > 0 && currentWindow.used > 0)) continue
      rate = currentWindow.used / currentWindow.cost
      since = currentWindow.from
    } else if (currentWindow) {
      // 校准生效时应覆盖本窗此前已显示的暂估，仍然尊重实际失准分界。
      since = Math.min(since, currentWindow.from)
    }
    for (const [model, entry] of prices) {
      if (entry.pool !== pool) continue
      rates.push({ model, key: window.key, minutes: window.minutes, rate: rate * entry.price / 1e6,
        since: Math.max(since, boundary, entry.since),
        ...(provisional && { provisional: true, until: currentWindow.time, partial: !!currentWindow.partial }) })
    }
  }
  return rates
}

/** 独立服务是当前 Profile 的唯一写入者。只保存合格区间的计数，不留原会话身份或文本。 */
export function createAntigravityCalibration(directory, id, startup, signal) {
  const home = antigravityHome(startup)
  if (!home || !directory) return
  const path = join(directory, 'agy-usage.sqlite3')
  const source = createHash('sha256').update(JSON.stringify([home, startup])).digest('hex')
  const states = new Map()
  const cache = new Map()
  let updatedAt, pending
  async function sample(snapshot) {
    const { windows, updatedAt: time } = snapshot
    const intervals = []
    for (const minutes of [fiveHourMinutes, weeklyMinutes]) {
      if (!states.has(minutes)) states.set(minutes, {})
      const group = windows.filter(w => w.minutes === minutes && Number.isFinite(w.remaining))
        .map(w => ({ ...w, key: bucketId(w) })).sort((a, b) => a.key.localeCompare(b.key))
      const interval = advance(states.get(minutes), time, group)
      if (interval) intervals.push(interval)
    }
    const active = usageWindows(windows, time)
    const earliest = Math.min(...intervals.map(s => s.from),
      ...Array.from(active.values(), w => w.used > 0 ? w.from : Infinity))
    const sessions = Number.isFinite(earliest) ? await recentUsage(home, earliest, signal, cache).catch(() => []) : []
    windowCosts(active, sessions)
    const accepted = []
    for (const interval of intervals) {
      const tokensByModel = measuredInterval(sessions, interval.from, time)
      const entry = { ...interval, tokensByModel }
      if (tokensByModel && intervalCost(entry)) accepted.push(entry)
    }
    signal.throwIfAborted()
    if (updatedAt !== time) return
    using db = new DatabaseSync(path)
    db.exec(`CREATE TABLE IF NOT EXISTS samples (
      agent TEXT, source TEXT, time INTEGER, minutes INTEGER, data TEXT, PRIMARY KEY(agent, time, minutes))`)
    db.prepare('DELETE FROM samples WHERE time < ? OR (agent = ? AND source <> ?)').run(time - lookbackMs, id, source)
    const save = db.prepare('INSERT OR IGNORE INTO samples VALUES (?, ?, ?, ?, ?)')
    for (const entry of accepted) save.run(id, source, time, entry.minutes, JSON.stringify(entry))
    const rows = db.prepare('SELECT data FROM samples WHERE agent=? AND source=? ORDER BY time').all(id, source)
    // 分界标在第一段上。旧样本逐日过期或服务重启后，也不能把新比例套到换档前。
    return antigravityRates(rows.map(row => JSON.parse(row.data)), windows, row => {
      db.prepare(`UPDATE samples SET data=json_set(data, '$.boundary', 1)
        WHERE agent=? AND source=? AND time=? AND minutes=?`).run(id, source, row.time, row.minutes)
    }, active)
  }
  function read(snapshot) {
    if (!snapshot.updatedAt || snapshot.staleUntil) {
      states.clear()
      return
    }
    if (updatedAt !== snapshot.updatedAt) {
      updatedAt = snapshot.updatedAt
      pending = sample(snapshot).catch(() => undefined)
    }
    return pending
  }
  read.clear = () => {
    updatedAt = pending = undefined
    states.clear()
    cache.clear()
    if (existsSync(path)) {
      using db = new DatabaseSync(path)
      db.prepare('DELETE FROM samples WHERE agent=?').run(id)
    }
  }
  return read
}
