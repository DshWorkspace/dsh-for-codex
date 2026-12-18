import { Worker } from 'node:worker_threads'

export const lookbackMs = 14 * 86_400_000
const interval = 10

/** 两组单价权重对周额度百分点做无截距最小二乘拟合。样本共线时不能区分两组。 */
function fit(samples) {
  let aa = 0, ab = 0, bb = 0, ay = 0, by = 0, n = 0
  for (const { weights: [a, b], drop } of samples.slice(-30)) {
    if (!(a + b > 0)) continue
    aa += a * a
    ab += a * b
    bb += b * b
    ay += a * drop
    by += b * drop
    n++
  }
  const det = aa * bb - ab * ab
  let rates = []
  if (n >= 3 && det > 1e-8 * aa * bb) rates = [(ay * bb - by * ab) / det, (by * aa - ay * ab) / det]
  else if (n >= 2 && bb === 0) rates = [ay / aa]
  else if (n >= 2 && aa === 0) rates = [undefined, by / bb]
  return rates.map(rate => Number.isFinite(rate) && rate > 0 ? rate : undefined)
}

/** 每个快照已经包含该次响应。区间从起点的下一次响应算到终点，跨会话按时间合并。 */
export function calibrateWeekly(points) {
  const accounts = new Map()
  for (const row of points.sort((a, b) => a.time - b.time)) {
    const { account, plan, time, used, reset, id } = row
    if (!account) {
      for (const state of accounts.values()) state.start = undefined
      continue
    }
    let state = accounts.get(account)
    if (!state) accounts.set(account, state = { plans: new Map(), seen: new Set() })
    if (!plan || !id) {
      state.start = undefined
      continue
    }
    if (state.seen.has(id)) continue
    state.seen.add(id)
    const { start, latest } = state
    state.latest = { time, used, plan }
    // 重置时多个连接可能交错上报新旧窗口。单次跳满整个采样段且重置时间倒退时不跨接。
    const crossed = start?.reset > 0 && (start.reset * 1000 <= time || reset > 0 && reset < start.reset && used - latest.used >= interval)
    if (start && start.plan === plan && used >= start.used && !crossed) {
      // 不可估的调用使整个区间失效，仍占用最近 30 段中的名额。
      state.weights[row.family] += row.weight ?? NaN
      const drop = used - start.used
      if (drop < interval) continue
      let samples = state.plans.get(plan)
      if (!samples) state.plans.set(plan, samples = [])
      samples.push({ weights: state.weights, drop })
    }
    state.start = row
    state.weights = [0, 0]
  }
  for (const state of accounts.values()) {
    for (const [plan, samples] of state.plans) state.plans.set(plan, fit(samples))
    delete state.seen
    delete state.start
    delete state.weights
  }
  return accounts
}

/** 同一 Host 下的会话共用一次校准。只有新快照可能补齐一段样本时才重新读取日志。
 * Worker 完成即退出，常驻内存只保留系数和最后的采样位置。 */
export function createWeeklyCalibration(ownerSignal) {
  const homes = new Map()
  return function subscribe(home, signal, wake) {
    if (!home) return
    let state = homes.get(home)
    if (!state) homes.set(home, state = { listeners: new Set() })
    state.listeners.add(wake)
    signal.addEventListener('abort', () => state.listeners.delete(wake), { once: true })
    function refresh(row) {
      // 即使日志暂时不可读，也以本次尝试的读数为准，避免每次响应都重扫同一批文件。
      state.at = Date.now()
      state.attempt = row
      const worker = new Worker(new URL('./weekly-calibration-worker.mjs', import.meta.url), { workerData: home })
      state.worker = worker
      const stop = () => worker.terminate()
      ownerSignal?.addEventListener('abort', stop, { once: true })
      worker.once('message', accounts => {
        state.accounts = accounts
        for (const notify of state.listeners) notify()
      })
      worker.once('error', () => { /* 额度估算不可用时保留原生统计。 */ })
      worker.once('exit', () => {
        state.worker = undefined
        ownerSignal?.removeEventListener('abort', stop)
      })
      worker.unref()
    }
    return row => {
      const last = state.accounts?.get(row.account)?.latest
      const previous = state.attempt?.account === row.account && (!last || last.time < state.attempt.time) ? state.attempt : last
      const newer = !previous || row.time > previous.time && (row.plan !== previous.plan
        || row.used < previous.used || row.used - previous.used >= interval)
      if (!state.worker && (!state.at || Date.now() - state.at >= lookbackMs || newer && row.time > state.at)) {
        refresh(row)
      }
      return state.accounts?.get(row.account)?.plans
    }
  }
}
