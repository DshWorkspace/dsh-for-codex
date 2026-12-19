import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { acpAgentBrand } from '../../../shared/acp-presets.js'

export function grokHome(env = {}) {
  return env.GROK_HOME || join(env.HOME || homedir(), '.grok')
}

/** 旧版 Grok ACP 的 updates 只有整轮耗时，首 Token 在同一会话的事件日志。
 * 只按原生提示索引关联，回退后复用过的编号不能唯一指向一轮。 */
export async function grokAcpTimings(config, { sessionId, cwd }, signal) {
  if (acpAgentBrand(config.command) !== 'grok' || !isAbsolute(cwd) || !/^[\w-]+$/u.test(sessionId)) return
  let path = grokHome(config.env)
  for (const part of ['sessions', encodeURIComponent(cwd), sessionId]) {
    path = join(path, part)
    if (!(await lstat(path)).isDirectory()) return
  }
  const file = join(path, 'events.jsonl')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1) return
  const events = await readFile(file, { encoding: 'utf8', signal })
  const metrics = {}
  const seen = new Set()
  let current
  for (const line of events.split('\n')) {
    if (!line) continue
    let event
    try { event = JSON.parse(line) } catch { current = undefined; continue }
    if (event.type === 'turn_started') {
      current = undefined
      const { turn_number: index, session_id: id, session_relationship: relationship } = event
      if (id !== sessionId || relationship !== 'primary' || !Number.isSafeInteger(index)) continue
      if (seen.has(index)) {
        delete metrics[index]
        continue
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
  return metrics
}
