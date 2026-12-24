import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import protobuf from 'protobufjs'
import { antigravityRates, createAntigravityCalibration } from '../src/host/acp/antigravity-calibration.mjs'
import { estimateAntigravityUsage } from '../src/client/native-acp/usage.js'
import { input, sessionId, step, terminal } from './support/acp-history.mjs'

const start = Date.UTC(2026, 11, 20)
const helium = 'gemini-helium-high'
const neon = 'gemini-4-neon-xhigh'
const carbon = 'gemini-4-carbon-medium'
const hydrogen = 'gemini-4-hydrogen-low'
const opus = 'claude-opus-5-5-high'
const sonnet = 'claude-sonnet-5-5-low'
const weekly = { key: '0:gemini-weekly', minutes: 10080, group: 'Gemini', resetsAt: 5e9 }
const short = { key: '0:gemini-5h', minutes: 300, group: 'Gemini', resetsAt: 5e9 }
const third = { key: '1:3p-weekly', minutes: 10080, group: 'Claude and GPT', resetsAt: 5e9 }
const windows = [weekly, short, third]

// 旧库的单模型区间。按真实窗口 key 和等价 Token 读取，无须改写历史。
function samples({ key, minutes }, model, drop, count = 8) {
  return Array.from({ length: count }, (_, i) => ({ key, minutes, model, tokens: 1e6, drop, from: start + i }))
}
function call(model) {
  return { model, time: start + 60000, usage: { uncachedInputTokens: 500000, cacheReadTokens: 2000000, outputTokens: 80000 } }
}
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`)
}

test('同池旧样本按官方价格合并，组序变化和首次使用其他模型不影响换算', () => {
  const moved = [{ ...third, key: '0:3p-weekly' }, { ...weekly, key: '1:gemini-weekly' }, short]
  const rows = samples(weekly, helium, 1.25).map((s, i) => i % 2
    ? { ...s, key: '1:gemini-weekly', model: neon, drop: 2.5 } : s)
  const rates = antigravityRates([...rows, ...samples(short, helium, 5), ...samples(third, opus, 20)], moved)
  const read = (...calls) => estimateAntigravityUsage(calls, { rates, windows: moved })
  const mixed = read(call(helium), call(neon), call(carbon), call(hydrogen))
  assert.deepEqual(mixed.map(r => r.key), [short.key, '1:gemini-weekly'])
  near(mixed[0].value, 5 + 10 + 5 * 4 / 1.5 + 5)
  near(mixed[1].value, 1.25 + 2.5 + 1.25 * 4 / 1.5 + 1.25)
  const claude = read(call(sonnet))
  assert.equal(claude.length, 1)
  assert.equal(claude[0].key, '0:3p-weekly')
  near(claude[0].value, 10)
  assert.deepEqual(read(call(helium), call(sonnet)), [])
  const fork = read({ ...call(helium), inherited: true }, { ...call(neon), inherited: false })
  assert.ok(fork.every(r => r.branch))
  near(fork[0].value, 10)
  near(fork[1].value, 2.5)
  for (const missing of [{ model: 'gemini-pro-orchestrator-neon' }, { model: 'gemini-helium-unknown' },
    { time: start - 1 }, { usage: undefined }, { inherited: null }]) {
    assert.deepEqual(read(call(helium), { ...call(helium), ...missing }), [])
  }
  assert.deepEqual(estimateAntigravityUsage([call(neon)], { rates, windows: moved, staleUntil: 1 }), [])
})

test('错池、未知价格、错误周期和不完整的区间不能凑够样本，失准只影响该池该周期', () => {
  const rows = samples(weekly, helium, 1.25, 7)
  const last = { ...rows[0], from: start + 8 }
  for (const invalid of [{ model: opus }, { model: 'gemini-pro-orchestrator' }, { minutes: 300 },
    { key: '0:other-weekly' }, { key: '0:3p-weekly' }, { tokens: null }, { tokensByModel: { [helium]: 1e6, [opus]: 50 } },
    { model: carbon, from: Date.UTC(2026, 10, 28) }]) {
    assert.deepEqual(antigravityRates([...rows, { ...last, ...invalid }], windows), [])
  }
  assert.deepEqual(antigravityRates([...rows, last], [weekly, { ...weekly, key: '1:gemini-weekly' }]), [])
  const rates = antigravityRates([...rows, { ...last, drop: 2 }, ...samples(short, neon, 10)], windows)
  const values = estimateAntigravityUsage([call(helium)], { windows, rates })
  assert.equal(values.length, 1)
  assert.equal(values[0].minutes, 300)
  near(values[0].value, 5)
})

test('持续同向偏离从第一个异常段重新校准，单次或反向偏离不会划分新阶段', () => {
  const previous = samples(weekly, helium, 1.25, 30)
  const ratesAfter = changes => antigravityRates([...previous,
    ...changes.map((drop, i) => ({ ...previous[0], drop, from: start + previous.length + i }))], windows)
  for (const drop of [0.625, 2.5]) {
    const changes = Array(8).fill(drop)
    const since = start + previous.length
    for (const n of [3, 7]) assert.deepEqual(ratesAfter(changes.slice(0, n)), [])
    const rates = ratesAfter(changes)
    const read = time => estimateAntigravityUsage([{ ...call(neon), time }], { rates, windows })
    assert.deepEqual(read(since - 1), [])
    near(read(since)[0].value, drop * 2)
  }
  for (const changes of [[2.5, 1.25, 1.25], [2.5, 2.5, 0.625, 0.625]]) {
    const result = ratesAfter([...changes, ...Array(9).fill(1.25)])
    assert.ok(result.length && result.every(r => r.since < start + previous.length))
  }
})

async function calibration(t) {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  const config = { command: 'agy', args: ['acp', '--gemini_dir=' + dirname(home), '--app_data_dir=' + basename(home)] }
  const connect = (id = 'test', options = config) => createAntigravityCalibration(home, id, options, t.signal)
  const calibrate = connect()
  await mkdir(join(home, 'conversations'))
  const summaries = new DatabaseSync(join(home, 'conversation_summaries.db'))
  t.after(() => summaries.close())
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, last_modified_time TEXT, status TEXT, not_fully_idle INT, killed INT, step_count INT)')
  let time = start - 60000
  async function write(models, id = sessionId) {
    const folder = join(home, 'brain', id, '.system_generated', 'logs')
    await mkdir(folder, { recursive: true })
    using steps = new DatabaseSync(join(home, 'conversations', id + '.db'))
    steps.exec('CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
    const save = steps.prepare('INSERT OR REPLACE INTO steps VALUES (?, 15, 3, ?)')
    const stamp = s => protobuf.Writer.create().uint32(8).int64(s / 1000).finish()
    let log = input(0, 'not saved')
    for (const [i, model] of models.entries()) {
      const now = time - 30000 + 2000 * i
      log += step(i + 1, 'PLANNER_RESPONSE', 'private', {
        created_at: new Date(now).toISOString(), model, input_tokens: 50, cache_read_tokens: 200, output_tokens: 8,
      })
      save.run(i + 1, protobuf.Writer.create().uint32(10).bytes(stamp(now)).uint32(66).bytes(stamp(now + 1000)).finish())
    }
    await writeFile(join(folder, 'transcript_full.jsonl'), log)
    summaries.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, NULL, ?, ?, 0, 0, ?)')
      .run(id, new Date(time - 10000).toISOString(), 'CASCADE_RUN_STATUS_IDLE', models.length + 1)
  }
  const read = async (remaining, other = 100, source = calibrate, shortRemaining = remaining) => {
    const snapshot = { updatedAt: time, windows: [
      { ...weekly, remaining }, { ...short, remaining: shortRemaining }, { ...third, remaining: other },
      { ...third, key: '1:3p-5h', minutes: 300, remaining: other },
    ] }
    time += 60000
    const result = await source(snapshot)
    assert.deepEqual(await source(snapshot), result)
    return result
  }
  await read(100)
  await read(100)
  const db = new DatabaseSync(join(home, 'agy-usage.sqlite3'), { readOnly: true })
  t.after(() => db.close())
  const records = () => db.prepare('SELECT data FROM samples ORDER BY time').all().map(row => JSON.parse(row.data))
  return { connect, calibrate, config, write, read, records }
}

test('真实步骤同一会话切换模型按价格合计，重复读数不重计，重启恢复且隔离来源', async t => {
  const { write, read, records, connect, calibrate, config } = await calibration(t)
  let remaining = 100
  for (let i = 0; i < 8; i++) {
    const models = i % 2 ? [helium, neon, helium] : [neon]
    await write(models)
    remaining -= i % 2 ? 4 : 2
    assert.deepEqual(await read(remaining), [])
    const rates = await read(remaining)
    if (i < 7) assert.deepEqual(rates, [])
    else {
      near(rates.find(r => r.model === helium).rate, 0.01)
      near(rates.find(r => r.model === neon).rate, 0.02)
      assert.deepEqual(await read(remaining, 100, connect()), rates)
    }
  }
  assert.equal(records().length, 16)
  assert.deepEqual(records().at(-1).tokensByModel, { [helium]: 200, [neon]: 100 })
  assert.doesNotMatch(JSON.stringify(records()), /not saved|private|same-id/)
  assert.deepEqual(await read(remaining, 100, connect('second')), [])
  assert.equal(records().length, 16)
  assert.deepEqual(await read(remaining, 100, connect('test', { ...config, env: { PROFILE: 'other' } })), [])
  assert.equal(records().length, 0)
  calibrate.clear()
  assert.deepEqual(await read(remaining), [])
})

test('跨池、其他会话、同时下跌、错池或未知模型均不进入校准库', async t => {
  const { write, read, records, calibrate } = await calibration(t)
  for (const [models, remaining, other, concurrent] of [
    [[neon, opus], 99, 100], [[opus], 98, 100], [['unknown'], 97, 100], [[neon], 96, 99], [[neon], 95, 99, true],
  ]) {
    await write(models)
    if (concurrent) await write([helium], 'other')
    await read(remaining, other)
    await read(remaining, other)
    assert.deepEqual(records(), [])
  }
  // 两个周池同时下降，5 小时窗口只有 3p 下降，可独立归属。
  await write([opus])
  await read(94, 98, calibrate, 95)
  await read(94, 98, calibrate, 95)
  assert.deepEqual(records().map(r => r.key), ['3p-5h'])
})

test('漂移分界随样本持久化，重启后从偏离首段计数', async t => {
  const { write, read, records, connect, calibrate } = await calibration(t)
  let remaining = 100, source = calibrate
  for (let i = 0; i < 16; ++i) {
    await write([helium])
    remaining -= i < 8 ? 1 : 2
    await read(remaining, 100, source)
    const rates = await read(remaining, 100, source)
    if (i === 10) {
      assert.deepEqual(records().filter(s => s.boundary).map(s => s.from), [records()[16].from, records()[16].from])
      source = connect()
      await read(remaining, 100, source)
      await read(remaining, 100, source)
    }
    if (i >= 10 && i < 15) assert.deepEqual(rates, [])
    if (i === 15) {
      assert.equal(rates.find(r => r.model === helium).since, records()[16].from)
      near(rates.find(r => r.model === helium).rate, 0.02)
      source.clear()
      assert.equal(records().length, 0)
    }
  }
})
