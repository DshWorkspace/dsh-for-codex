import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { acpAgentBrand } from '../../../shared/acp-presets.js'

// 读取位置随会话计时快照一起回收，不把去重索引或日志摘要发给浏览器。
const checkpoints = new WeakMap()

export function grokHome(env = {}) {
  return env.GROK_HOME || join(env.HOME || homedir(), '.grok')
}

/** 旧版 Grok ACP 的 updates 只有整轮耗时，首 Token 在同一会话的事件日志。
 * 只按原生提示索引关联，回退后复用过的编号不能唯一指向一轮。 */
export async function grokAcpTimings(config, { sessionId, cwd }, signal, previous) {
  signal?.throwIfAborted()
  if (acpAgentBrand(config.command) !== 'grok' || !isAbsolute(cwd) || !/^[\w-]+$/u.test(sessionId)) return
  let path = grokHome(config.env)
  for (const part of ['sessions', encodeURIComponent(cwd), sessionId]) {
    path = join(path, part)
    if (!(await lstat(path)).isDirectory()) return
  }
  const file = join(path, 'events.jsonl')
  const stat = await lstat(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) return
  const identity = JSON.stringify([file, String(stat.dev), String(stat.ino)])
  const version = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  const before = checkpoints.get(previous)
  const same = before?.identity === identity
  signal?.throwIfAborted()
  if (same && before.version === version) return previous
  if (!stat.size) return {}
  await using handle = await open(file, 'r')
  const size = Number(stat.size)
  const stream = (start, end, highWaterMark) =>
    handle.createReadStream({ start, end: end - 1, highWaterMark, signal, autoClose: false })
  let hash = createHash('sha256')
  let offset = 0
  // 原地改写也可能使文件变长。与 agy 一样，先分块核对前缀，校验通过才接续未完成轮次。
  if (same && before.size < size) {
    for await (const chunk of stream(0, before.size, 512 * 1024)) hash.update(chunk)
    if (hash.copy().digest().equals(before.digest)) offset = before.size
    else hash = createHash('sha256')
  }
  const metrics = offset ? { ...previous } : {}
  const seen = new Set(offset ? before.seen : undefined)
  let current = offset && before.current ? { ...before.current } : undefined
  signal?.throwIfAborted()
  const input = stream(offset, size, 256 * 1024)
  let bytes = offset, complete
  input.on('data', chunk => {
    bytes += chunk.length
    complete = chunk.at(-1) === 10
    hash.update(chunk)
  })
  function consume(event) {
    if (event.type === 'turn_started') {
      current = undefined
      const { turn_number: index, session_id: id, session_relationship: relationship } = event
      if (id !== sessionId || relationship !== 'primary' || !Number.isSafeInteger(index)) return
      if (seen.has(index)) {
        delete metrics[index]
        return
      }
      seen.add(index)
      current = { index, start: Date.parse(event.ts), model: typeof event.model_id === 'string' ? event.model_id : undefined }
    } else if (current && event.type === 'first_token') {
      const ttftMs = Date.parse(event.ts) - current.start
      if (ttftMs >= 0) current.ttftMs ??= ttftMs
    } else if (current && event.type === 'turn_ended') {
      const { index, model, ttftMs } = current
      if (ttftMs <= Date.parse(event.ts) - current.start) metrics[index] = { model, ttftMs }
      current = undefined
    }
  }
  const lines = createInterface({ input, crlfDelay: Infinity })
  lines.on('line', line => {
    if (!line || signal?.aborted) return
    try { consume(JSON.parse(line)) } catch { current = undefined }
  })
  await once(lines, 'close')
  signal?.throwIfAborted()
  // 保留没有换行的末条有效事件，但半行不能作为下一次追加的边界。
  if (complete && bytes === size) checkpoints.set(metrics, { identity, version, size, digest: hash.digest(), seen, current })
  return metrics
}
