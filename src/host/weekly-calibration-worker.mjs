import { closeSync, globSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData as home } from 'node:worker_threads'
import { calibrateWeekly, lookbackMs } from './weekly-calibration.mjs'
import { createWeeklyReader } from './weekly-usage.mjs'

const cutoff = Date.now() - lookbackMs
const points = []
const chunk = Buffer.allocUnsafe(512 * 1024)
const relevant = /"(?:session_meta|turn_context|token_usage_record|token_count|compacted|context_compacted|task_started|task_complete|turn_aborted|thread_rolled_back|user_message|UserMessage)"/

// 跳过工具输出等大行。只解码可能影响估算的记录，末尾半行留到下次刷新。
function readLog(path) {
  const consume = createWeeklyReader(point => {
    if (point.time >= cutoff) points.push(point)
  })
  const file = openSync(path, 'r')
  try {
    let tail = Buffer.alloc(0)
    for (;;) {
      const size = readSync(file, chunk)
      if (!size) break
      const block = chunk.subarray(0, size)
      const data = tail.length ? Buffer.concat([tail, block]) : block
      let start = 0
      for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
        if (!relevant.test(data.toString('latin1', start, Math.min(end, start + 220)))) continue
        try {
          consume(JSON.parse(data.toString('utf8', start, end)))
        } catch {
          return false
        }
      }
      tail = Buffer.from(data.subarray(start))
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
