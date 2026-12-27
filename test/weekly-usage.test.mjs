import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { watchSubagentUsage } from '../src/host/subagent-usage.mjs'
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
const speed = (service_tier, thread_id) => event('thread_settings_applied', { thread_id, thread_settings: { service_tier } })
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

test('速度按响应和所属线程取值，切档不追溯，未知或模型不支持的档位不估算', () => {
  const points = []
  const read = createWeeklyReader(row => points.push(row))
  const usage = tokens(125000)
  function call(model, tier, thread_id = 'child') {
    const row = response(String(points.length), model, usage)
    Object.assign(row.payload, { thread_id, service_tier: tier })
    read(row)
    read(snapshot(10, usage))
  }
  read(meta({ id: 'child', forked_from_id: 'parent' }))
  read(speed('priority', 'parent'))
  call(astra)
  read(speed('ultrafast', 'child'))
  call(sol)
  call(astra, 'standard')
  read(speed(undefined, 'child'))
  read(speed('default', 'parent'))
  call(astra)
  call('gpt-6.3-astra')
  call('gpt-6.3-astra', 'fast')
  read(speed('future', 'child'))
  call(sol)
  read(speed(null, 'child'))
  call(sol)
  read(speed('priority', 'child'))
  call(sol)
  read(speed('default', 'child'))
  call(astra)
  assert.deepEqual(points.map(p => p.weight), [1, 1.5, 1, 6, undefined, 2 / 3, undefined, 0.25, 0.5, 1])
})

test('Business 的 Fast 优惠按响应时间和当时套餐判定', () => {
  const points = []
  const read = createWeeklyReader(row => points.push(row))
  const usage = tokens(125000)
  read(meta())
  read(speed('priority'))
  for (const plan of ['team', 'self_serve_business_prolite', 'pro']) {
    for (const date of ['2026-12-31T23:59:59-08:00', '2027-01-01T00:00:00-08:00']) {
      read(response(String(points.length), astra, usage, 't', Date.parse(date) - now))
      read(snapshot(10, usage, plan))
    }
  }
  assert.deepEqual(points.map(p => p.weight), [1, 2, 1, 2, 2, 2])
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
  assert.equal(next({ between: speed('priority') }), next() * 2)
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

const summary = tokens(242156, 241506, 2464)
const compressed = (turn, id = 'summary') => [
  response(id, 'gpt-6.3-astra', summary, turn),
  record('compacted', { compaction_response_id: id }),
  event('token_count', { rate_limits: null, info: { last_token_usage: { ...tokens(0), total_tokens: 29081 } } }),
]

test('跨轮、嵌套和归档的子代理各计自身，刷新系数与主线程回退时重算归属', { timeout: 5000 }, async t => {
  const home = await directory(t)
  const root = { id: 'root', path: join(home, 'root.jsonl') }
  const child = { id: 'child', path: join(home, 'child.jsonl'), parentThreadId: 'root', agentNickname: 'A' }
  const nested = { id: 'nested', path: join(home, 'nested.jsonl'), parentThreadId: 'child', agentNickname: 'B' }
  const plans = new Map([['pro', [0.1, 0.2]]])
  const rates = () => plans
  const unit = tokens(125000)
  function logged(thread_id, turn_id, root_turn_id, number, model = astra, tier = 'default') {
    const call = response(turn_id, model, unit, turn_id)
    Object.assign(call.payload, { thread_id, root_turn_id, thread_token_usage: tokens(number * 125000) })
    return lines(start(turn_id), speed(tier, thread_id), call, call, snapshot(10, unit))
  }
  await writeFile(root.path, lines(meta({ id: 'root' })) + logged('root', 'r1', 'r1', 1) + logged('root', 'r2', 'r2', 2))
  await writeFile(child.path, lines(meta({ id: 'child', parent_thread_id: 'root' }))
    + logged('root', 'r1', 'r1', 1) + logged('child', 'first', 'r1', 1) + logged('child', 'second', 'r2', 2, sol, 'priority'))
  await writeFile(nested.path + '.zst', zstdCompressSync(lines(meta({ id: 'nested', parent_thread_id: 'child' }))
    + logged('nested', 'third', 'r2', 1, astra, 'ultrafast')))
  const rootReader = createRolloutFacts(root.path, t.signal, root.id, null, false, rates)
  await rootReader.read()
  let next = Promise.withResolvers()
  const lists = []
  const monitor = watchSubagentUsage(async (method, params) => {
    lists.push([method, params.ancestorThreadId, params.archived])
    return { data: params.archived ? [nested, child] : [child] }
  }, root, rootReader, t.signal, rates, rows => next.resolve(rows))
  const values = rows => rows.map(row => [row.id, row.turnId, row.calls, row.usage?.totalTokens, row.models, row.weekly?.toFixed(2)])
  const first = await next.promise
  assert.deepEqual(values(first), [
    ['child', 'r1', 1, 125000, [astra], '0.10'],
    ['child', 'r2', 1, 125000, [sol], '0.10'],
    ['nested', 'r2', 1, 125000, [astra], '0.60'],
  ])
  assert.doesNotMatch(JSON.stringify(first), /private-account|first|second|third|jsonl/)
  next = Promise.withResolvers()
  plans.set('pro', [0.3, 0.4])
  monitor.update()
  assert.deepEqual(values(await next.promise).map(row => row.at(-1)), ['0.30', '0.20', '1.80'])
  next = Promise.withResolvers()
  await appendFile(root.path, lines(event('thread_rolled_back', { num_turns: 1 })))
  await rootReader.read()
  monitor.update()
  assert.deepEqual(values(await next.promise), [['child', 'r1', 1, 125000, [astra], '0.30']])
  assert.deepEqual(lists, [['thread/list', 'root', false], ['thread/list', 'root', true]])
})

test('分支用首响应确定继承量，切换 persistent 后仍只估算新增调用，回退后恢复原范围', async t => {
  const file = join(await directory(t), 'fork.jsonl')
  const model = 'gpt-6.3-astra'
  const usage = tokens(375000)
  function round(turn_id, effort, number) {
    const call = response(turn_id, model, usage, turn_id)
    call.payload.thread_id = 'thread'
    call.payload.thread_token_usage = tokens(10000 + number * 375000, 7000, 200)
    return lines(start(turn_id), record('turn_context', { turn_id, effort, model }), call, snapshot(10, usage))
  }
  await writeFile(file, lines(meta({ forked_from_id: 'parent' })) + round('a', 'xhigh', 1))
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [0.1]]]))
  const first = await reader.read()
  const calls = new Map(Object.entries(first.turnModelCalls))
  const initial = applyUsageFrame(undefined, first, calls)
  assert.equal(first.tokenUsage.totalTokens, 385200)
  assert.equal(weeklyTotal(initial, first.tokenUsage), 0.1)
  await appendFile(file, round('b', 'persistent', 2))
  const next = await reader.read({ changesOnly: true })
  calls.set('b', next.turnModelCalls.b)
  const both = applyUsageFrame(initial, next, calls)
  assert.equal(next.tokenUsage.totalTokens, 760200)
  assert.equal(weeklyTotal(both, next.tokenUsage), 0.2)
  assert.equal(both.byTurn.get('b').weekly, 0.1)
  for (const key of ['totalTokens', 'cacheReadTokens', 'outputTokens']) {
    assert.equal(weeklyTotal(both, { ...next.tokenUsage, [key]: next.tokenUsage[key] + 1 }), undefined)
  }
  await appendFile(file, lines(event('thread_rolled_back', { num_turns: 1 })))
  const back = await reader.read({ changesOnly: true })
  calls.delete('b')
  const rolledBack = applyUsageFrame(both, back, calls)
  assert.equal(weeklyTotal(rolledBack, back.tokenUsage), 0.1)
  // 原地替换成相同轮次和用量的非分支记录，不能沿用旧的继承量。
  await writeFile(file, lines(meta()) + round('a', 'xhigh', 1))
  const replaced = await reader.read({ changesOnly: true })
  assert.equal(weeklyTotal(applyUsageFrame(rolledBack, replaced, calls), back.tokenUsage), undefined)
})

test('只有明确分支的首轮差额可扣除，普通会话、后续缺口和缺少系数的调用不能补算', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  for (const [fork, first, model] of [[false, 2, astra], [true, 1, astra], [true, 2, sol]]) {
    const a = response('a', astra, usage, 'a')
    const b = response('b', model, usage, 'b')
    a.payload.thread_token_usage = tokens(125000 * first)
    b.payload.thread_token_usage = tokens(375000)
    await writeFile(file, lines(meta(fork ? { forked_from_id: 'parent' } : {}), start('a'), a, snapshot(1, usage),
      start('b'), b, snapshot(2, usage)))
    const frame = await createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [1]]])).read()
    const stats = applyUsageFrame(undefined, frame, new Map(Object.entries(frame.turnModelCalls)))
    assert.equal(stats.byTurn.get('a').weekly, 1)
    assert.equal(weeklyTotal(stats, frame.tokenUsage), undefined)
  }
})

test('工具等待期间本轮和会话合计持续包含最新调用，迟到的套餐快照只校正该调用', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const plans = new Map([['pro', [1]], ['prolite', [2]]])
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => plans)
  const usage = tokens(125000)
  const pending = response('two', astra, usage, 't', 1000)
  pending.payload.turn_token_usage = pending.payload.thread_token_usage = tokens(250000)
  const rows = [meta(), start('t'), response('one', astra, usage), snapshot(10, usage), speed('priority'),
    record('response_item', { type: 'function_call', name: 'wait', call_id: 'tool' }), pending]
  await writeFile(file, lines(...rows))
  const initial = await reader.read()
  const calls = new Map(Object.entries(initial.turnModelCalls))
  const waiting = applyUsageFrame(undefined, initial, calls)
  assert.equal(waiting.byTurn.get('t').weekly, 3)
  assert.equal(weeklyTotal(waiting, initial.tokenUsage), 3)
  assert.equal(initial.tokenUsage.totalTokens, 250000)
  assert.equal(await reader.read({ changesOnly: true }), null)

  const points = []
  const consume = createWeeklyReader(row => points.push(row))
  for (const row of rows) consume(row)
  assert.equal(points.length, 1)
  const actual = snapshot(1, usage, 'prolite')
  actual.timestamp = new Date(now + 152000).toISOString()
  await appendFile(file, lines(speed('default'), record('response_item', { type: 'function_call_output', call_id: 'tool' }, 152000), actual))
  const patch = await reader.read({ changesOnly: true })
  assert.deepEqual(patch.turnModelCalls.t.map(call => call.index), [1])
  calls.set('t', [calls.get('t')[0], ...patch.turnModelCalls.t])
  const confirmed = applyUsageFrame(waiting, patch, calls)
  assert.equal(confirmed.byTurn.get('t').weekly, 5)
  assert.equal(weeklyTotal(confirmed, initial.tokenUsage), 5)
  consume(actual)
  assert.deepEqual(points.map(p => p.plan), ['pro', 'prolite'])
})

test('普通响应只在等待快照时暂估，配对失败或轮次终止后撤回原调用', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  for (const end of [snapshot(10, tokens(123)), event('token_count', { rate_limits: null }),
    event('turn_aborted'), event('task_complete', { turn_id: 't' }), response('next', astra, usage)]) {
    await writeFile(file, lines(meta(), start('t'), snapshot(10, usage), response('one', astra, usage)))
    const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [1]]]))
    assert.deepEqual((await reader.read()).turnModelCalls.t[0].weekly, [0, 1])
    await appendFile(file, lines(end))
    const patch = await reader.read({ changesOnly: true })
    assert.equal(patch.turnModelCalls.t[0].index, 0)
    assert.equal(patch.turnModelCalls.t[0].weekly, undefined)
    if (end.type === 'token_usage_record') assert.deepEqual(patch.turnModelCalls.t[1].weekly, [0, 1])
    if (end.payload.type === 'task_complete') {
      await appendFile(file, lines(snapshot(10, usage)))
      assert.deepEqual((await reader.read()).turnModelCalls.t[0].weekly, [0, 1])
    }
  }
})

test('等待快照不能沿用过期窗口，也不能为未知模型补算', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  const before = snapshot(38, usage)
  before.payload.rate_limits.primary.resets_at = Math.ceil(now / 1000) + 1
  for (const call of [response('expired', astra, usage, 't', 2000), response('other', 'unknown', usage)]) {
    await writeFile(file, lines(meta(), start('t'), before, call))
    const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [1]]]))
    assert.equal((await reader.read()).turnModelCalls.t[0].weekly, undefined)
  }
})

test('生成摘要没上报额度时立即按之前的套餐估算，后续确认同档则保留，校准仍断段', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  const before = snapshot(38, usage)
  before.payload.rate_limits.primary.resets_at = Math.ceil(now / 1000) + 3600
  const compact = compressed('b')
  compact[0].payload.thread_token_usage = tokens(367156, 241506, 2464)
  const rows = [meta(), start('a'), response('one', astra, usage, 'a'), before, event('task_complete', { turn_id: 'a' }),
    start('b'), ...compact, event('task_complete', { turn_id: 'b', duration_ms: 56620 })]
  await writeFile(file, lines(...rows))
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [0.136]]]))
  const initial = await reader.read()
  const calls = new Map(Object.entries(initial.turnModelCalls))
  const stats = applyUsageFrame(undefined, initial, calls)
  assert.equal(formatWeekly(stats.byTurn.get('b').weekly), '≈0.009%')
  assert.equal(formatWeekly(weeklyTotal(stats, initial.tokenUsage)), '≈0.145%')
  await appendFile(file, lines(start('c'), response('two', astra, usage, 'c'), snapshot(39, usage),
    response('three', astra, usage, 'c'), snapshot(12, usage, 'prolite')))
  const next = await reader.read()
  assert.deepEqual(next.turnModelCalls.b, initial.turnModelCalls.b)
  const points = []
  const consume = createWeeklyReader(row => points.push(row))
  for (const row of rows) consume(row)
  assert.equal(points.length, 2)
  assert.equal(points[1].plan, undefined)
})

test('压缩后第一次套餐记录换档，跨轮和同轮的临时估算都撤回，保留各档已确认的调用', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  const plans = new Map([['pro', [1]], ['prolite', [2]]])
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => plans)
  await writeFile(file, lines(meta(), start('a'), response('one', astra, usage, 'a'), snapshot(38, usage),
    start('b'), ...compressed('b'), start('c'), ...compressed('c', 'second')))
  const initial = await reader.read()
  const calls = new Map(Object.entries(initial.turnModelCalls))
  const stats = applyUsageFrame(undefined, initial, calls)
  assert.ok(weeklyTotal(stats) > 1)
  await appendFile(file, lines(response('next', astra, usage, 'c'), snapshot(10, usage, 'prolite')))
  const patch = await reader.read({ changesOnly: true })
  for (const [id, suffix] of Object.entries(patch.turnModelCalls)) calls.set(id, calls.get(id).slice(0, suffix[0].index).concat(suffix))
  const changed = applyUsageFrame(stats, patch, calls)
  assert.equal(changed.byTurn.get('a').weekly, 1)
  assert.equal(changed.byTurn.get('b').weekly, undefined)
  assert.equal(calls.get('c')[0].weekly, undefined)
  assert.equal(weeklyCall(calls.get('c')[1], changed.weeklyRates), 2)
  assert.equal(weeklyTotal(changed), undefined)
})

test('只对能归属的压缩响应暂估，不能把缺失的快照配给下次调用，也不能恢复已回退的轮次', async t => {
  const file = join(await directory(t), 'thread.jsonl')
  const usage = tokens(125000)
  const expired = snapshot(38, usage)
  expired.payload.rate_limits.primary.resets_at = Math.floor(now / 1000)
  const reader = createRolloutFacts(file, t.signal, 'thread', null, false, () => new Map([['pro', [1]]]))
  const [call, compact, empty] = compressed('t', 'missing')
  await writeFile(file, lines(meta(), start('t'), expired, ...compressed('t', 'expired'), snapshot(5, usage),
    response('ordinary', astra, usage), empty,
    response('other', astra, usage), compact, empty,
    call, compact, response('next', astra, usage), empty,
    start('remove'), ...compressed('remove')))
  const initial = await reader.read()
  assert.ok(initial.turnModelCalls.remove[0].weekly)
  assert.deepEqual(initial.turnModelCalls.t.map(call => call.weekly), Array(5).fill(undefined))
  await appendFile(file, lines(event('thread_rolled_back', { num_turns: 1 })))
  assert.equal((await reader.read({ changesOnly: true })).turnModelCalls.remove, null)
  await appendFile(file, lines(snapshot(10, usage, 'prolite')))
  assert.equal((await reader.read({ changesOnly: true }))?.turnModelCalls, undefined)
})

test('后台从活跃与归档日志共同校准，补发只含系数，后续读数复用结果', { timeout: 10000 }, async t => {
  const home = await directory(t)
  const sessions = join(home, 'sessions')
  const archived = join(home, 'archived_sessions')
  await Promise.all([mkdir(sessions), mkdir(archived)])
  const usage = tokens(1250000)
  const segment = (i, counts = usage) => lines(response('id' + i, astra, counts, 't', i), snapshot(i * 10, counts))
  const large = record('response_item', { output: 'A'.repeat(2 * 1024 * 1024) })
  // Fast 半份输入和标准档整份输入都消耗 10 个百分点，校准不能把加速混入基础系数。
  await writeFile(join(archived, 'old.jsonl'), lines(meta(), start('t')) + segment(0)
    + lines(large, speed('priority')) + segment(1, tokens(625000)))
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
