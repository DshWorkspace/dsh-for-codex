import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { equivalentTokens } from '../../shared/equivalent-tokens.js'
import { fiveHourMinutes, weeklyMinutes } from '../../shared/account-quota.js'
import { lookbackMs } from '../weekly-calibration.mjs'
import { runningSummary } from './antigravity-directory.mjs'
import { antigravityHome, readAntigravityHistory } from './antigravity-history.mjs'

// 原生 ID 来自 agy models 和本机记录（含 Hydrogen 的 tiered-high）。以下模型的缓存读取和输出均为输入的 0.05 和 5 倍，
// 因此每百万等价 Token 只需乘输入单价。价格来源和生效范围见 agy Web UI 用量设计。
const prices = new Map()
const levels = ['low', 'medium', 'high']
const extended = [...levels, 'xhigh']
for (const [pool, model, price, efforts, since = 0] of [
  ['gemini', 'gemini-helium', 1.5, extended],
  ['gemini', 'gemini-4-hydrogen', 1.5, [...extended, 'tiered-high']],
  ['gemini', 'gemini-4-neon', 3, extended],
  ['gemini', 'gemini-4-carbon', 4, levels, Date.UTC(2026, 11, 1)],
  ['3p', 'claude-opus-5-5', 4, levels],
  ['3p', 'claude-sonnet-5-5', 2, levels],
]) {
  for (const effort of efforts) prices.set(model + '-' + effort, { pool, price, since })
}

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
    const entry = prices.get(model)
    if (entry?.pool !== pool || sample.from < entry.since || !Number.isFinite(tokens) || tokens < 0) return
    cost += tokens * entry.price / 1e6
  }
  if (cost > 0) return cost
}

// 只在余量稳定后核对这一段有变化的会话。模型组是账户级读数，不能只看当前标签页。
async function measuredInterval(home, from, to, signal) {
  let sessions
  {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    sessions = db.prepare(`SELECT conversation_id, parent_conversation_id, last_modified_time, status,
      not_fully_idle, killed, step_count FROM conversation_summaries`).all()
  }
  let owner
  const tokens = new Map()
  for (const row of sessions) {
    if (Date.parse(row.last_modified_time) < from && !runningSummary(row)) continue
    const id = row.conversation_id
    if (runningSummary(row) || !/^[\w-]+$/.test(id)) return
    const history = await readAntigravityHistory(home, id, undefined, signal, true, row.parent_conversation_id || undefined)
    if (!history?.measurements?.size || history.stepCount !== row.step_count
      || history.forkedFromId && history.forkedThrough == null) return
    for (const call of history.measurements.values()) {
      if (call.step <= history.forkedThrough || call.timing?.completedAt < from) continue
      if (call.time < from && call.compaction) continue
      const usage = call.usage
      if (!(call.time >= from && call.timing?.completedAt <= to) || !call.model || call.compaction
        || owner && owner !== id || !usage
        || ![usage.inputTokens, usage.cachedReadTokens, usage.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return
      owner = id
      const count = equivalentTokens({ uncachedInputTokens: usage.inputTokens, cacheReadTokens: usage.cachedReadTokens,
        outputTokens: usage.outputTokens })
      tokens.set(call.model, (tokens.get(call.model) ?? 0) + count)
    }
  }
  if (tokens.size) return Object.fromEntries(tokens)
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
  if (rate) return { rate, since: recent[0].from }
}

/** 同池模型共享校准。按原有网页协议发布每个模型的等价 Token 系数，单次和合计使用同一价格表。 */
export function antigravityRates(samples, windows, markBoundary) {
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
    const result = calibratePool(rows, markBoundary)
    if (!result) continue
    for (const [model, entry] of prices) {
      if (entry.pool !== pool) continue
      rates.push({ model, key: window.key, minutes: window.minutes, rate: result.rate * entry.price / 1e6,
        since: Math.max(result.since, entry.since) })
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
    const accepted = []
    const totals = new Map()
    for (const interval of intervals) {
      if (!totals.has(interval.from)) totals.set(interval.from, await measuredInterval(home, interval.from, time, signal))
      const tokensByModel = totals.get(interval.from)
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
    })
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
    if (existsSync(path)) {
      using db = new DatabaseSync(path)
      db.prepare('DELETE FROM samples WHERE agent=?').run(id)
    }
  }
  return read
}
