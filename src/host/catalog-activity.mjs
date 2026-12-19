import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { historyIndexLocation, watchNativeFiles } from './history-watch.mjs'

const batchSize = 128

/** 原生库没有跨线程的变更序号。让 SQLite 在内存中比较游标，只把变化行交给 Host。
 * 只读连接只在有人查看目录时存在，检查点保留到下一次连接。 */
function activityReader(database, since, checkpoints, recent, signal) {
  let db, identity

  function close() {
    db?.close()
    db = undefined
  }
  signal.addEventListener('abort', close, { once: true })

  return async function read() {
    try {
      const { dev, ino } = statSync(database, { bigint: true })
      const file = `${dev}:${ino}`
      if (!db || identity !== file) {
        close()
        db = new DatabaseSync(database, { readOnly: true })
        identity = file
        db.exec(`PRAGMA temp_store = MEMORY;
          CREATE TEMP TABLE activity (thread_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL) WITHOUT ROWID`)
        db.exec('BEGIN')
        const restore = db.prepare('INSERT INTO temp.activity VALUES (?, ?)')
        let count = 0
        for (const [id, ordinal] of checkpoints) {
          restore.run(id, ordinal)
          if (++count % batchSize === 0) await setImmediate(undefined, { signal })
        }
        db.exec('COMMIT')
      }

      // 游标和消息需要来自同一份快照。旧索引只有创建时间，较新索引优先采纳回复完成时间。
      db.exec('BEGIN')
      const hasCompletion = db.prepare("SELECT 1 FROM pragma_table_info('thread_items') WHERE name = 'completed_at_ms'").get()
      const time = hasCompletion ? 'COALESCE(completed_at_ms, created_at_ms)' : 'created_at_ms'
      const updates = db.prepare(`SELECT p.thread_id AS id, p.next_rollout_ordinal AS ordinal, a.ordinal AS previous,
        CASE WHEN a.ordinal IS NULL THEN (
          SELECT ${time} FROM thread_items WHERE thread_id = p.thread_id
            AND item_type IN ('userMessage', 'agentMessage') ORDER BY rollout_ordinal DESC LIMIT 1
        ) WHEN p.next_rollout_ordinal > a.ordinal THEN (
          SELECT MAX(${time}) FROM thread_items WHERE thread_id = p.thread_id
            AND rollout_ordinal >= a.ordinal AND rollout_ordinal < p.next_rollout_ordinal
            AND item_type IN ('userMessage', 'agentMessage')
        ) END AS time
        FROM thread_history_projection_state p LEFT JOIN temp.activity a USING (thread_id)
        WHERE p.next_rollout_ordinal IS NOT a.ordinal`)
      const changes = []
      let added = 0
      for (const row of updates.iterate()) {
        changes.push(row)
        if (row.previous === null) added++
        // 首次连接可能逐个访问数千条会话的最近消息，批次之间让出 Host 事件循环。
        if (changes.length % batchSize === 0) await setImmediate(undefined, { signal })
      }
      if (!checkpoints.size) {
        db.exec('INSERT INTO temp.activity SELECT thread_id, next_rollout_ordinal FROM thread_history_projection_state')
      } else if (changes.length) {
        const save = db.prepare('INSERT OR REPLACE INTO temp.activity VALUES (?, ?)')
        for (const { id, ordinal } of changes) save.run(id, ordinal)
      }
      // 只有缺少原有线程时才需要反向查找被删除的检查点。
      const { count } = db.prepare('SELECT count(*) AS count FROM thread_history_projection_state').get()
      const removed = count === checkpoints.size + added ? [] : db.prepare(`DELETE FROM temp.activity
        WHERE thread_id NOT IN (SELECT thread_id FROM thread_history_projection_state) RETURNING thread_id`).all()
      db.exec('COMMIT')
      // 游标和活动时间必须同时提交，避免在通知发出前断开的查看者漏掉整批消息。
      for (const { thread_id } of removed) checkpoints.delete(thread_id)
      const entries = []
      for (const { id, ordinal, time } of changes) {
        checkpoints.set(id, ordinal)
        if (time >= since && time > (recent.get(id) ?? 0)) {
          recent.set(id, time)
          entries.push([id, time])
        }
      }
      return entries
    } catch {
      // 索引首次创建、升级或暂不可读时丢弃本次事务，下一次落盘从已提交的检查点继续。
      close()
      return []
    }
  }
}

function observeHistoryActivity(database, since) {
  const subscribers = new Set()
  const recent = new Map()
  const checkpoints = new Map()
  let watch, ready

  return function subscribe(publish, signal) {
    if (!watch) {
      ready = false
      watch = new AbortController()
      const lifetime = watch.signal
      const read = activityReader(database, since, checkpoints, recent, lifetime)
      let timer, retryTimer, files
      let reading = false, dirty = false
      async function notify() {
        if (reading) { dirty = true; return }
        reading = true
        const changes = await read()
        if (lifetime.aborted) return
        reading = false
        const entries = ready ? changes : [...recent]
        ready = true
        if (entries.length) for (const send of subscribers) send({ type: 'activity', entries })
        if (dirty && !lifetime.aborted) { dirty = false; scheduleRead() }
      }
      function scheduleRead() {
        timer ??= setTimeout(() => {
          timer = undefined
          void notify()
        }, 120).unref()
      }
      function retry() {
        files.abort()
        retryTimer ??= setTimeout(() => {
          retryTimer = undefined
          bindFiles()
          void notify()
        }, 1000).unref()
      }
      function bindFiles() {
        files = new AbortController()
        if (!watchNativeFiles([database, `${database}-wal`], scheduleRead, files.signal, retry)) retry()
      }
      bindFiles()
      lifetime.addEventListener('abort', () => {
        files.abort()
        clearTimeout(timer)
        clearTimeout(retryTimer)
      }, { once: true })
      void notify()
    }
    subscribers.add(publish)
    signal.addEventListener('abort', () => {
      subscribers.delete(publish)
      if (subscribers.size) return
      watch.abort()
      watch = undefined
    }, { once: true })
    // 首次核对完成前加入的页面会一起收到补齐断线期间消息的快照。
    if (ready && recent.size) publish({ type: 'activity', entries: [...recent] })
  }
}

/** 为同一原生历史索引共享一次只读活动监听，侧栏无需加载会话正文。 */
export function createCatalogActivityMonitor() {
  const since = Date.now()
  const observers = new Map()
  return function watchCatalogActivity(sqliteHome, publish, signal) {
    const { database } = historyIndexLocation(undefined, sqliteHome)
    if (!database || signal.aborted) return
    if (!observers.has(database)) observers.set(database, observeHistoryActivity(database, since))
    observers.get(database)(publish, signal)
  }
}
