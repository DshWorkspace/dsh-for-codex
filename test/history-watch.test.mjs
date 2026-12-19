import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { watch } from 'node:fs'
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createCatalogActivityMonitor } from '../src/host/catalog-activity.mjs'
import { watchNativeHistory } from '../src/host/history-watch.mjs'
import { readAntigravityHistory, watchAntigravity } from '../src/host/acp/antigravity-history.mjs'
import { terminal, input, step, sessionId } from './support/acp-history.mjs'

test('agy 连续落盘合并正文核对，末次通知不丢失，退出观察后不再读', { timeout: 4000 }, async t => {
  const f = await terminal(t)
  const { signal } = f.controller
  const fileEvents = watch(dirname(f.full), { signal })
  const refreshes = []
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  watchAntigravity(f.transport.antigravityHome, sessionId, changed => refreshes.push(changed), signal)
  for (let i = 0; i < 6; i++) {
    const event = once(fileEvents, 'change')
    await appendFile(f.full, input(i, '更新'))
    await event
    await new Promise(setImmediate)
    if (i === 5) f.controller.abort()
    t.mock.timers.tick(80)
    await new Promise(setImmediate)
    if (i === 0) assert.deepEqual(refreshes, [true])
  }
  t.mock.timers.tick(500)
  assert.deepEqual(refreshes, [true, true])
})

test('agy 跨块长行和半行保持字节检查点，简版切换到完整日志重新解释相同的原始参数', async t => {
  const f = await terminal(t)
  const read = previous => readAntigravityHistory(f.transport.antigravityHome, sessionId, previous, t.signal)
  const prompt = input(0, '长'.repeat(400000))
  const tools = step(1, 'PLANNER_RESPONSE', '', { tool_calls: [{ name: 'read_file', args: { Path: '"file"' } }] })
  const prefix = prompt + tools
  const result = Buffer.from(step(2, 'GENERIC', '成功'))
  const split = result.indexOf('成') + 1
  await writeFile(f.file, Buffer.concat([Buffer.from(prefix), result.subarray(0, split)]))
  const partial = await read()
  assert.equal(partial.offset, Buffer.byteLength(prefix))
  assert.equal(partial.log[1].update.rawInput.Path, 'file')
  await appendFile(f.file, result.subarray(split))
  const complete = await read(partial)
  assert.equal(complete.log[0], partial.log[0])
  assert.equal(complete.log.at(-1).update.rawOutput, '成功')
  await writeFile(f.full, prefix)
  await appendFile(f.full, result)
  const full = await read(complete)
  assert.equal(full.log[1].update.rawInput.Path, '"file"')
  await writeFile(f.full, input(0, '新'.repeat(400000)) + tools + result + input(3, '追加'))
  const rewritten = await read(full)
  assert.equal(rewritten.log[0].update.content.text[0], '新')
  assert.equal(rewritten.log.at(-1).update.content.text, '追加')
})

async function fixture(t) {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime', 'watch-'))
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, controller }
}

function activityIndex(directory) {
  const db = new DatabaseSync(join(directory, 'thread_history_1.sqlite'))
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_ordinal INTEGER NOT NULL);
    CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_type TEXT,
      PRIMARY KEY (thread_id, rollout_ordinal));`)
  return db
}

test('目录活动首次核对让出事件循环，后续单行变化不向 Host 返回整个检查点列表', { timeout: 5000 }, async t => {
  const { directory, controller } = await fixture(t)
  using db = activityIndex(directory)
  db.exec(`WITH RECURSIVE threads(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM threads WHERE n < 2000)
      INSERT INTO thread_history_projection_state SELECT cast(n AS TEXT), 1 FROM threads;`)
  const append = db.prepare("INSERT INTO thread_items VALUES (?, ?, ?, 'agentMessage')")
  const advance = db.prepare('UPDATE thread_history_projection_state SET next_rollout_ordinal = ? WHERE thread_id = ?')
  const time = Date.now() + 10000
  append.run('1', 0, time)
  const prepare = DatabaseSync.prototype.prepare
  let rows = 0, reader
  // 统计实际从 SQLite 返回给 JS 的记录数，不依赖查询文本或机器速度。
  t.mock.method(DatabaseSync.prototype, 'prepare', function (...args) {
    const statement = prepare.apply(this, args)
    if (this === db) return statement
    reader = this
    const { all, iterate } = statement
    statement.all = function (...args) {
      const result = all.apply(this, args)
      rows += result.length
      return result
    }
    statement.iterate = function* (...args) {
      for (const row of iterate.apply(this, args)) {
        rows++
        yield row
      }
    }
    return statement
  })
  const watch = createCatalogActivityMonitor()
  let next = Promise.withResolvers()
  const seen = []
  watch(directory, value => { seen.push(value.entries); next.resolve() }, controller.signal)
  const initial = rows
  await next.promise
  assert.deepEqual(seen, [[['1', time]]])
  assert.ok(initial < 2000, '首次读取不应同步处理全部会话')
  next = Promise.withResolvers()
  rows = 0
  db.exec('BEGIN')
  append.run('2', 1, time + 1)
  advance.run(2, '2')
  db.exec('COMMIT')
  await next.promise
  assert.deepEqual(seen[1], [['2', time + 1]])
  assert.ok(rows < 10, '单次更新返回了 ' + rows + ' 行')
  controller.abort()
  assert.equal(reader.isOpen, false)
})

test('目录活动快速重连仍能收到首帧，删除、重建和检查点回退后继续跟随', { timeout: 5000 }, async t => {
  const { directory, controller } = await fixture(t)
  using db = activityIndex(directory)
  const watch = createCatalogActivityMonitor()
  const time = Date.now() + 1000
  const message = db.prepare("INSERT OR REPLACE INTO thread_items VALUES (?, ?, ?, 'agentMessage')")
  const cursor = db.prepare('INSERT OR REPLACE INTO thread_history_projection_state VALUES (?, ?)')
  const first = new AbortController()
  message.run('a', 1, time)
  cursor.run('a', 2)
  watch(directory, () => {}, first.signal)
  first.abort()
  const received = new EventEmitter()
  const initial = once(received, 'activity')
  watch(directory, frame => received.emit('activity', Object.fromEntries(frame.entries)), controller.signal)
  assert.deepEqual(await initial, [{ a: time }])
  const removed = once(received, 'activity')
  db.exec("BEGIN; DELETE FROM thread_history_projection_state WHERE thread_id = 'a'")
  message.run('b', 2, time + 1)
  cursor.run('b', 3)
  db.exec('COMMIT')
  assert.deepEqual(await removed, [{ b: time + 1 }])
  const returned = once(received, 'activity')
  db.exec('BEGIN')
  message.run('a', 1, time + 2)
  cursor.run('a', 2)
  cursor.run('b', 1)
  db.exec('COMMIT')
  assert.deepEqual(await returned, [{ a: time + 2 }])
  const after = once(received, 'activity')
  db.exec('BEGIN')
  message.run('b', 1, time + 3)
  cursor.run('b', 2)
  db.exec('COMMIT')
  assert.deepEqual(await after, [{ b: time + 3 }])
})

test('监听配置的 SQLite 目录，包括新建和替换后的历史 WAL', async t => {
  const { directory, controller } = await fixture(t)
  const sqliteHome = join(directory, 'sqlite')
  await mkdir(sqliteHome)
  const wal = join(sqliteHome, 'thread_history_1.sqlite-wal')
  const replacement = join(sqliteHome, 'replacement')
  await writeFile(replacement, 'new WAL')

  const changes = new EventEmitter()
  const waitForChange = () => once(changes, 'change', { signal: AbortSignal.timeout(2_000) })
  assert.equal(watchNativeHistory({ codexHome: directory, sqliteHome }, () => changes.emit('change'), controller.signal), true)

  const firstChange = waitForChange()
  await rename(replacement, wal)
  await firstChange

  const nextChange = waitForChange()
  await appendFile(wal, 'updated WAL')
  await nextChange

  const databaseChange = waitForChange()
  await writeFile(join(sqliteHome, 'thread_history_1.sqlite'), 'checkpoint')
  await databaseChange
})

test('仅监听目标 rollout，取消后停止报告文件变更', async t => {
  const { directory, controller } = await fixture(t)
  const otherController = new AbortController()
  t.after(() => otherController.abort())
  const path = join(directory, 'rollout.jsonl')
  await writeFile(path, '')
  let cancelledEvents = 0
  const observed = new EventEmitter()
  const options = { thread: { path }, codexHome: directory }
  assert.equal(watchNativeHistory(options, () => cancelledEvents++, otherController.signal), true)
  assert.equal(watchNativeHistory(options, () => observed.emit('change'), controller.signal), true)
  otherController.abort()

  let activeEvents = 0
  observed.on('change', () => activeEvents++)
  await writeFile(join(directory, 'another-rollout.jsonl'), '')
  const indexed = new EventEmitter()
  watch(directory, { signal: controller.signal }, (_, filename) => {
    if (filename === 'state_5.sqlite-wal') indexed.emit('change')
  })
  const indexChange = once(indexed, 'change', { signal: AbortSignal.timeout(2_000) })
  await writeFile(join(directory, 'state_5.sqlite-wal'), '')
  await indexChange
  assert.equal(activeEvents, 0)

  const changed = once(observed, 'change', { signal: AbortSignal.timeout(2_000) })
  await appendFile(path, '{}\n')
  await changed
  assert.equal(cancelledEvents, 0)
})

test('已取消的调用或不存在的监听目录不会创建监听器', async t => {
  const { directory, controller } = await fixture(t)
  const unexpectedChange = () => assert.fail('收到无可用监听器的变更')
  assert.equal(watchNativeHistory({ codexHome: directory }, unexpectedChange, AbortSignal.abort()), false)
  assert.equal(watchNativeHistory({ codexHome: join(directory, 'missing') }, unexpectedChange, controller.signal), false)
})
