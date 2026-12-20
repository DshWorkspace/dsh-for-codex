import { statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { historyProjectionId } from '../shared/history-projection.js'
import { inputTexts } from '../shared/user-input.js'
import { rolloutPaths } from './rollout-file.mjs'

const { directory, database } = workerData

// 原生路径可能指向已压缩的旧文件。仅核对目录登记的文件，不遍历历史目录。
function fileStamp(path) {
  for (const file of rolloutPaths(path)) {
    const info = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (info) return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
  }
}

/** 状态库和目录同时确认归属后才使用本机投影。重开只读快照以识别同路径数据库替换。 */
function project(threads, read) {
  using state = new DatabaseSync(join(directory, 'state_5.sqlite'), { readOnly: true })
  state.exec('BEGIN')
  const lookup = state.prepare('SELECT rollout_path, source, archived, history_mode FROM threads WHERE id=?')
  using db = threads.some(t => t.historyMode === 'paginated') && statSync(database, { throwIfNoEntry: false })
    ? new DatabaseSync(database, { readOnly: true }) : null
  db?.exec('BEGIN')
  const checkpoint = db?.prepare('SELECT * FROM thread_history_projection_state WHERE thread_id=?')
  const messages = read && db?.prepare(`SELECT item_json FROM thread_items
    WHERE thread_id=? AND item_type='userMessage' ORDER BY rollout_ordinal DESC`)
  const file = db && statSync(database, { bigint: true })
  return threads.map(thread => {
    try {
      const record = lookup.get(thread.id)
      if (!record || record.source !== thread.source || record.rollout_path !== thread.path ||
        record.history_mode !== thread.historyMode || !!record.archived !== !!thread.archived) return null
      const stamp = fileStamp(thread.path)
      if (!stamp) return null
      const id = historyProjectionId(thread)
      if (thread.historyMode === 'legacy') return { version: JSON.stringify([id, stamp]) }
      const progress = checkpoint?.get(id)
      if (!progress) return null
      const version = JSON.stringify([String(file.dev), String(file.ino), stamp, progress])
      if (!read) return { version }
      // 游标与用户条目必须在同一份快照中。条目不符合原生格式时改走 App Server。
      const texts = []
      for (const row of messages.iterate(id)) {
        const item = JSON.parse(row.item_json)
        if (item.type !== 'userMessage') return null
        texts.push(...inputTexts(item))
      }
      return { version, texts }
    } catch { return null }
  })
}

parentPort.on('message', ({ threads, read, port }) => {
  try {
    port.postMessage(project(threads, read))
  } catch {
    port.postMessage([])
  } finally { port.close() }
})
