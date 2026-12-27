import { closeSync, globSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData as home } from 'node:worker_threads'
import { calibrateWeekly, lookbackMs } from './weekly-calibration.mjs'
import { createWeeklyReader } from './weekly-usage.mjs'

const cutoff = Date.now() - lookbackMs
const points = []
const chunk = Buffer.allocUnsafe(512 * 1024)
const relevant = /"(?:session_meta|thread_settings_applied|turn_context|token_usage_record|token_count|compacted|context_compacted|task_started|task_complete|turn_aborted|thread_rolled_back|user_message|UserMessage)"/

// 跳过工具输出等大行。只解码可能影响估算的记录，末尾半行留到下次刷新。
function readLog(path) {
  const consume = createWeeklyReader(point => {
    if (point.time >= cutoff) points.push(point)
  })
  const file = openSync(path, 'r')
  try {
    const tail = []
    for (;;) {
      const size = readSync(file, chunk)
      if (!size) break
      const data = chunk.subarray(0, size)
      let start = 0
      for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
        const part = data.subarray(start, end)
        const line = tail.length ? Buffer.concat([...tail, part]) : part
        tail.length = 0
        if (!relevant.test(line.toString('latin1', 0, 220))) continue
        try {
          consume(JSON.parse(line.toString('utf8')))
        } catch {
          return false
        }
      }
      // 读缓冲区会复用。跨块行只在遇到换行时合并一次。
      if (start < size) tail.push(Buffer.from(data.subarray(start)))
    }
    return true
  } finally {
    closeSync(file)
  }
}

for (const name of globSync(['sessions/**/*.jsonl', 'archived_sessions/**/*.jsonl'], { cwd: home })) {
  const path = join(home, name)
  if (statSync(path).mtimeMs >= cutoff && !readLog(path)) throw new Error('缺少完整的周额度校准记录')
}
parentPort.postMessage(calibrateWeekly(points))
