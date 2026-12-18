import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createRolloutFacts } from '../src/host/rollout-facts.mjs'
import { createWeeklyReader } from '../src/host/weekly-usage.mjs'
import { calibrateWeekly, createWeeklyCalibration } from '../src/host/weekly-calibration.mjs'
import { applyUsageFrame } from '../src/client/native-dsh/rollout-projection.js'
import { formatWeekly, weeklyCall, weeklyTotal } from '../src/client/native-chat/weekly-usage.js'

const now = Date.now() - 10000
const record = (type, payload, offset = 0) => ({ type, payload, timestamp: new Date(now + offset).toISOString() })
const event = (type, fields, offset) => record('event_msg', { type, ...fields }, offset)
const meta = options => record('session_meta', { creator_account_id: 'private-account', originator: 'codex-tui', ...options })
const tokens = (input, cached = 0, output = 0) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
})
const response = (id, model, usage, turn = 't', offset = 0) => record('token_usage_record', {
  turn_id: turn, model, response_id: id, usage, turn_token_usage: usage, thread_token_usage: usage,
}, offset)
const snapshot = (used, usage, plan = 'pro', slot = 'primary') => event('token_count', {
  rate_limits: { limit_id: 'codex', plan_type: plan, [slot]: { window_minutes: 10080, used_percent: used } },
  info: { last_token_usage: usage },
})
const lines = (...items) => items.map(item => JSON.stringify(item) + '\n').join('')
const start = turn_id => event('task_started', { turn_id })
const astra = 'gpt-6.2-astra'
const sol = 'gpt-6.2-sol'
const point = (time, used, weight, family = 0, plan = 'pro', account = 'a') =>
  ({ id: String(time), time, account, plan, used, family, weight })

test('周额度用混合样本区分 Astra 和 Sol，剔除重复、共线、缺失及重置交错的区间', () => {
  const rows = [point(0, 0, 1), point(1, 10, 50), point(2, 20, 100, 1), point(3, 25, 25), point(4, 30, 50, 1)]
  const fit = points => calibrateWeekly(points).get('a').plans.get('pro')
  assert.deepEqual(fit(rows.slice(0, 3)), [])
  assert.deepEqual(fit([...rows, rows[1], point(5, 40, NaN), point(6, 42, 100), { ...point(7, 45, 2), plan: null },
    point(8, 50, 300), { ...point(9, 0, 1), reset: 2000 }, { ...point(10, 75, 10), reset: 1000 }]), [0.2, 0.1])
  assert.deepEqual(fit([point(0, 0, 1), ...Array.from({ length: 6 }, (_, i) => point(i + 1, (i + 1) * 5, 10, i % 2))]),
    [])
})

test('同账号切换三个 Pro 档位不跨段，其他账号各自校准，缺样本不借系数', () => {
  const points = []
  for (const [plan, weight, account] of [['pro', 10], ['prolite', 5], ['promax', 25], ['pro', 50, 'b']]) {
    for (const used of [0, 10, 20]) points.push(point(points.length, used, weight, 0, plan, account))
  }
  points.push(point(points.length, 60, 100, 0, 'pro'), point(points.length + 1, 70, 1, 0, 'plus'))
  const results = calibrateWeekly(points)
  const plans = results.get('a').plans
  assert.deepEqual([...plans].map(([plan, [rate]]) => [plan, rate]), [['pro', 1], ['prolite', 2], ['promax', 0.4]])
  assert.equal(results.get('b').plans.get('pro')[0], 0.2)
  assert.equal(plans.get('plus'), undefined)
})

test('6.2 续聊校正只用于有证据的 WSL Pro 主会话首响应，压缩、分支和换套餐切断优惠', () => {
  const one = tokens(1000, 800, 30)
  const two = { ...tokens(1100, 100, 100), reasoning_output_tokens: 80 }
  const context = (turn_id, effort) => record('turn_context', { turn_id, effort, model: sol })
  function next({ options, plan, wsl = true, effort = 'high', between, model, previous = 'pro' } = {}) {
    const points = []
    const read = createWeeklyReader(p => points.push(p), wsl)
    for (const row of [meta(options), start('a'), context('a', 'high'), event('user_message'),
      response('1', sol, one, 'a'), snapshot(10, one, previous), event('task_complete', { turn_id: 'a' }),
      start('b'), context('b', effort), event('user_message'), between,
      response('2', model, two, 'b'), snapshot(11, two, plan, 'secondary')]) if (row) read(row)
    return points[1].weight
  }
  assert.equal(next(), (100 + 1000 / 20 + 100 * 5) * 2 / 1e6)
  for (const args of [{ options: { forked_from_id: 'x' } }, { options: { source: { subagent: {} } } },
    { wsl: false }, { plan: 'promax' }, { previous: 'prolite' }, { effort: 'low' }, { between: record('compacted', {}) },
    { between: event('turn_aborted') }]) assert.equal(next(args), 1505 * 2 / 1e6)
  assert.equal(next({ model: astra }), 1505 * 8 / 1e6)
  assert.equal(next({ model: 'gpt-6.3-astra' }), 1505 * (8 / 3) / 1e6)
  assert.equal(two.cached_input_tokens, 100)
})

async function directory(t) {
  await mkdir('.runtime', { recursive: true })
  const home = await mkdtemp(join(process.cwd(), '.runtime', 'weekly-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('后台从活跃与归档日志共同校准，补发只含系数，后续读数复用结果', { timeout: 10000 }, async t => {
  const home = await directory(t)
  const sessions = join(home, 'sessions')
  const archived = join(home, 'archived_sessions')
  await Promise.all([mkdir(sessions), mkdir(archived)])
  const usage = tokens(1250000)
  const segment = i => lines(response('id' + i, astra, usage, 't', i), snapshot(i * 10, usage))
  await writeFile(join(archived, 'old.jsonl'), lines(meta(), start('t')) + segment(0) + segment(1))
  const file = join(sessions, 'new.jsonl')
  await writeFile(file, lines(meta(), start('t')) + segment(2) + '{"type":"token_')
  const { promise, resolve } = Promise.withResolvers()
  const subscribe = createWeeklyCalibration(t.signal)
  const read = createRolloutFacts(file, t.signal, 'thread', null, false, subscribe(home, t.signal, resolve))
  const initial = await read.read({ changesOnly: true })
  assert.equal(initial.weeklyRates, undefined)
  assert.equal(JSON.stringify(initial).includes('private-account'), false)
  await promise
  const patch = await read.read({ changesOnly: true })
  assert.deepEqual(patch, { weeklyRates: [1, undefined] })
  const calls = new Map(Object.entries(initial.turnModelCalls))
  const stats = applyUsageFrame(applyUsageFrame(undefined, initial, calls), patch, calls)
  assert.equal(weeklyTotal(stats, initial.tokenUsage), 10)
  assert.equal(weeklyCall(calls.get('t')[0], stats.weeklyRates), 10)
  assert.equal(subscribe(home, t.signal, assert.fail)({ account: 'private-account', time: now + 2, plan: 'pro', used: 20 }).get('pro')[0], 1)
})

test('快照迟到、跨套餐、回退与换文件沿用调用后缀，覆盖不足不发布会话合计', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const plans = new Map([['pro', [1, 2]], ['prolite', [3, 4]]])
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => plans)
  const read = () => reader.read({ changesOnly: true })
  const usage = tokens(125000)
  const first = response('one', astra, usage, 'a')
  await writeFile(file, lines(meta(), start('a'), first, first))
  const initial = await read()
  assert.equal(initial.turnModelCalls.a.length, 1)
  assert.equal(initial.turnModelCalls.a[0].weekly, undefined)
  await appendFile(file, lines(snapshot(5, usage)))
  const delayed = await read()
  assert.deepEqual(delayed.turnModelCalls.a[0].weekly, [0, 1])
  const calls = new Map(Object.entries(delayed.turnModelCalls))
  const stats = applyUsageFrame(applyUsageFrame(undefined, initial, calls), delayed, calls)
  assert.equal(weeklyTotal(stats, initial.tokenUsage), 1)
  assert.equal(weeklyTotal(stats, { ...initial.tokenUsage, totalTokens: 200000 }), undefined)
  await appendFile(file, lines(start('b'), response('two', sol, usage, 'b'), record('compacted', {}), snapshot(6, tokens(0), 'prolite')))
  const next = await read()
  assert.deepEqual(next.weeklyRates, [1, 2, 3, 4])
  assert.deepEqual(next.turnModelCalls.b[0].weekly, [3, 0.25])
  calls.set('b', next.turnModelCalls.b)
  const both = applyUsageFrame(stats, next, calls)
  assert.equal(weeklyTotal(both), 2)
  const missing = applyUsageFrame(both, { weeklyRates: [1, 2] }, calls)
  assert.equal(weeklyTotal(missing), undefined)
  assert.equal(missing.byTurn.get('a').weekly, 1)
  await appendFile(file, lines(event('thread_rolled_back', { num_turns: 1 })))
  const rollback = await read()
  assert.equal(weeklyTotal(applyUsageFrame(missing, rollback, calls)), 1)
  await appendFile(file, lines(event('thread_rolled_back', { num_turns: 1 })))
  const empty = await read()
  assert.equal(applyUsageFrame(stats, empty, new Map()), undefined)
  await appendFile(file, lines(start('again'), response('again', astra, usage, 'again'), snapshot(9, usage)))
  const again = await read()
  assert.equal(weeklyTotal(applyUsageFrame(undefined, again, new Map(Object.entries(again.turnModelCalls)))), 1)
  await writeFile(file, lines(meta({ creator_account_id: null }), start('z'), response('z', sol, usage, 'z'), snapshot(2, usage)))
  const replaced = await read()
  assert.equal(replaced.weeklyRates, null)
  assert.equal(replaced.turnModelCalls.z[0].weekly, undefined)
  assert.equal(formatWeekly(0.000012), '<0.001%')
})
