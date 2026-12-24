import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import protobuf from 'protobufjs'
import { antigravityRates, createAntigravityCalibration } from '../src/host/acp/antigravity-calibration.mjs'
import { estimateAntigravityUsage } from '../src/client/native-acp/usage.js'
import { input, sessionId, step, terminal } from './support/acp-history.mjs'

const start = 1700000000000
const windows = [{ key: 'a', minutes: 10080, group: 'Gemini', resetsAt: 5e9 },
  { key: 'b', minutes: 300, group: 'Gemini', resetsAt: 5e9 }]
const samples = Array.from({ length: 8 }, (_, i) =>
  ({ key: 'a', minutes: 10080, from: start + i, model: 'one', tokens: 100, drop: 0.1 }))

test('两种窗口分别滚动验证，遗漏模型、混池、继承或过期时不显示错误合计', () => {
  assert.deepEqual(antigravityRates(samples.slice(0, 7), windows), [])
  assert.deepEqual(antigravityRates([...samples, { ...samples[0], drop: 1 }], windows), [])
  const rates = antigravityRates([...samples, ...samples.map(s => ({ ...s, key: 'b', minutes: 300, drop: 1 }))], windows)
  assert.equal(rates.length, 2)
  const quota = { rates, windows }
  const call = { model: 'one', time: start, usage: { uncachedInputTokens: 50, cacheReadTokens: 200, outputTokens: 8 } }
  const read = (...calls) => estimateAntigravityUsage(calls, quota)
  assert.deepEqual(read(call, call).map(r => r.value), [2, 0.2])
  assert.deepEqual(read({ ...call, inherited: true }, { ...call, inherited: false }).map(r => [r.branch, r.value]),
    [[true, 1], [true, 0.1]])
  for (const missing of [{ model: 'unknown' }, { time: start - 1 }, { usage: undefined }, { inherited: null }]) {
    assert.deepEqual(read(call, { ...call, ...missing }), [])
  }
  assert.deepEqual(estimateAntigravityUsage([call], { ...quota, staleUntil: 1 }), [])
  const other = { ...windows[0], key: 'other', group: 'other' }
  assert.deepEqual(estimateAntigravityUsage([call, { ...call, model: 'two' }], {
    windows: [...windows, other], rates: [...rates, { ...samples[0], ...other, model: 'two', since: start, rate: 0.2 }],
  }), [])
})

test('实际步骤与稳定余额形成校准，重复轮询不重计，重启只恢复当前配置的计量', async t => {
  const f = await terminal(t)
  const home = f.transport.antigravityHome
  const config = { command: 'agy', args: ['acp', '--gemini_dir=' + dirname(home), '--app_data_dir=' + basename(home)] }
  const calibrate = createAntigravityCalibration(home, 'test', config, t.signal)
  const second = createAntigravityCalibration(home, 'second', config, t.signal)
  await mkdir(join(home, 'conversations'))
  using steps = new DatabaseSync(join(home, 'conversations', sessionId + '.db'))
  steps.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
  using summaries = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, last_modified_time TEXT, status TEXT, not_fully_idle INT, killed INT, step_count INT)')
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?, NULL, ?, ?, 0, 0, 2)').run(sessionId, new Date(start + 5000000).toISOString(), 'CASCADE_RUN_STATUS_IDLE')
  let time = start - 60000
  const read = async remaining => {
    const snapshot = { updatedAt: time, windows: windows.map(w => ({ ...w, remaining })) }
    time += 60000
    const result = await calibrate(snapshot)
    assert.deepEqual(await calibrate(snapshot), result)
    assert.deepEqual(await second(snapshot), result)
    return result
  }
  await read(100)
  await read(100)
  let rates
  for (let i = 1; i <= 8; ++i) {
    const now = time - 30000
    await writeFile(f.full, input(0, 'not saved') + step(1, 'PLANNER_RESPONSE', 'private', {
      created_at: new Date(now).toISOString(), model: 'one', input_tokens: 50, cache_read_tokens: 200, output_tokens: 8,
    }))
    const stamp = s => protobuf.Writer.create().uint32(8).int64(s / 1000).finish()
    steps.prepare('INSERT OR REPLACE INTO steps VALUES (1, 15, 3, ?)').run(protobuf.Writer.create()
      .uint32(10).bytes(stamp(now)).uint32(66).bytes(stamp(now + 1000)).finish())
    assert.deepEqual(await read(100 - i), [])
    rates = await read(100 - i)
  }
  assert.deepEqual(rates.map(r => r.rate), [0.01, 0.01])
  const snapshot = { updatedAt: time, windows: windows.map(w => ({ ...w, remaining: 92 })) }
  assert.deepEqual(await createAntigravityCalibration(home, 'test', config, t.signal)(snapshot), rates)
  using db = new DatabaseSync(join(home, 'agy-usage.sqlite3'), { readOnly: true })
  const records = db.prepare('SELECT data FROM samples').all()
  assert.equal(records.length, 32)
  assert.doesNotMatch(JSON.stringify(records), /not saved|private|same-id/)
  assert.deepEqual(await createAntigravityCalibration(home, 'second', { ...config, env: { PROFILE: 'other' } }, t.signal)(snapshot), [])
  assert.equal(db.prepare('SELECT count(*) AS count FROM samples').get().count, 16)
  calibrate.clear()
  assert.equal(db.prepare('SELECT count(*) AS count FROM samples').get().count, 0)
  assert.deepEqual(await calibrate(snapshot), [])
})
