import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { equivalentTokens } from '../../shared/equivalent-tokens.js'
import { fiveHourMinutes, weeklyMinutes } from '../../shared/account-quota.js'
import { lookbackMs } from '../weekly-calibration.mjs'
import { runningSummary } from './antigravity-directory.mjs'
import { antigravityHome, readAntigravityHistory } from './antigravity-history.mjs'

// 只在余量稳定后核对这一段有变化的会话。模型组是账户级读数，不能只看当前标签页。
async function measuredInterval(home, from, to, signal) {
  let sessions
  {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    sessions = db.prepare(`SELECT conversation_id, parent_conversation_id, last_modified_time, status,
      not_fully_idle, killed, step_count FROM conversation_summaries`).all()
  }
  let model, owner, tokens = 0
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
        || usage?.cachedReadTokens == null || model && model !== call.model || owner && owner !== id) return
      model = call.model
      owner = id
      tokens += equivalentTokens({ uncachedInputTokens: usage.inputTokens, cacheReadTokens: usage.cachedReadTokens,
        outputTokens: usage.outputTokens })
    }
  }
  if (tokens > 0) return { model, tokens }
}

// 连续两次不变才确认端点。重置、反弹、断采或同时有多个组下降均不跨接。
function advance(state, time, windows) {
  const previous = state.last
  state.last = { time, windows }
  if (!previous || time - previous.time > 180_000 || !windows.length || previous.windows.length !== windows.length
    || windows.some((w, i) => {
      const old = previous.windows[i]
      return old.key !== w.key || old.group !== w.group || w.resetsAt !== old.resetsAt || w.remaining > old.remaining
    })) {
    state.anchor = undefined
    return
  }
  if (windows.some((w, i) => previous.windows[i].remaining !== w.remaining)) return
  const anchor = state.anchor
  state.anchor = state.last
  if (!anchor) return
  const drops = windows.flatMap((w, i) => {
    const drop = anchor.windows[i].remaining - w.remaining
    if (!(drop > 0)) return []
    return [{ from: anchor.time, time, key: w.key, minutes: w.minutes, reset: w.resetsAt, drop }]
  })
  if (drops.length === 1 && drops[0].reset > time / 1000) return drops[0]
}

/** 校准和验证按时间分开。只在同一个模型能重复解释同一额度池时采用候选权重。 */
export function antigravityRates(samples, windows) {
  const rates = []
  for (const rows of Map.groupBy(samples, s => JSON.stringify([s.model, s.minutes])).values()) {
    const recent = rows.slice(-30)
    const { model, key, minutes } = recent.at(-1)
    if (recent.length < 8 || recent.some(s => s.key !== key)) continue
    const current = windows.find(w => w.key === key && w.minutes === minutes)
    if (!current) continue
    const fit = Math.floor(recent.length * 0.7)
    const weights = recent.slice(0, fit).map(s => s.drop / s.tokens).sort((a, b) => a - b)
    const mid = Math.floor(weights.length / 2)
    const rate = (weights[mid] + weights[weights.length - 1 - mid]) / 2
    const verify = recent.slice(fit)
    if (!(rate > 0 && Number.isFinite(rate))
      || verify.filter(s => Math.abs(s.tokens * rate - s.drop) <= s.drop * 0.05).length < verify.length * 0.8) continue
    rates.push({ model, key, minutes, rate, since: recent[0].from })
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
      const interval = advance(states.get(minutes), time, group)
      if (interval) intervals.push(interval)
    }
    const accepted = []
    const totals = new Map()
    for (const interval of intervals) {
      if (!totals.has(interval.from)) totals.set(interval.from, await measuredInterval(home, interval.from, time, signal))
      const usage = totals.get(interval.from)
      if (usage) accepted.push({ ...interval, ...usage })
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
    return antigravityRates(rows.map(row => JSON.parse(row.data)), windows)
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
