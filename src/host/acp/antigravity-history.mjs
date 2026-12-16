import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { acpAgentBrand } from '../../shared/acp-presets.js'
import { watchNativeFiles } from '../history-watch.mjs'
import { replayEntry } from './history-read.mjs'

/** 只解析本机 agy 的数据目录。CLI 自身的日志目录 cli_dir_name 不影响会话库。 */
export function antigravityHome({ command, args = [], env = {} }) {
  if (acpAgentBrand(command) !== 'antigravity' || args[0] !== 'acp') return
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  let gemini = join(home, '.gemini')
  let app = 'antigravity-cli'
  for (let i = 1; i < args.length; i++) {
    const flag = /^--(gemini[-_]dir|app[-_]data[-_]dir)(?:=(.*))?$/.exec(args[i])
    if (!flag) continue
    const value = flag[2] ?? args[++i]
    if (!value) return
    if (flag[1].startsWith('app')) app = value
    else if (isAbsolute(value)) gemini = value
  }
  return join(gemini, app)
}

/** 会话锁文件在退出后依然存在。只检查已存在的文件，不创建、删除或长期占用锁。 */
export async function terminalOwnsSession(home, sessionId) {
  if (!home || process.platform === 'win32') return false
  const file = await open(join(home, 'presence', sessionId + '.lock'), 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!file) return false
  try {
    await tryLockExclusive(file.fd)
    return false
  } catch (error) {
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return true
    throw error
  } finally { await file.close() }
}

function transcripts(home, sessionId) {
  const logs = join(home, 'brain', sessionId, '.system_generated', 'logs')
  return [join(logs, 'transcript_full.jsonl'), join(logs, 'transcript.jsonl')]
}

/** 先监听后读取。文件可能在首条输入之后才出现，父目录创建或替换时重新绑定。 */
export function watchAntigravity(home, sessionId, refresh, signal) {
  const paths = transcripts(home, sessionId)
  let watcher
  let timer
  let reading = false
  let dirty = false
  function bind() {
    watcher?.abort()
    watcher = new AbortController()
    let targets = paths
    while (!watchNativeFiles(targets, schedule, watcher.signal, schedule)) {
      const parent = dirname(targets[0])
      if (parent === home || parent === targets[0]) break
      targets = [parent]
    }
  }
  function schedule() {
    if (signal.aborted) return
    dirty = true
    if (timer || reading) return
    timer = setTimeout(async () => {
      timer = undefined
      reading = true
      dirty = false
      bind()
      // 在途读取可能已取到旧文件的末尾。收到后续通知时再补读一次。
      try { await refresh() } catch { /* 保留上次完整快照，下一次通知继续。 */ }
      reading = false
      if (dirty) schedule()
    }, 50)
  }
  bind()
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    watcher.abort()
  }, { once: true })
}

function userText(content) {
  const start = '<USER_REQUEST>'
  const end = content.lastIndexOf('</USER_REQUEST>')
  if (!content.startsWith(start)) return content
  if (end < start.length) return ''
  return content.slice(start.length, end).replace(/^\r?\n|\r?\n$/gu, '')
}

/** 只转换可展示的步骤。原生 USER_INPUT 的环境附录、系统提示和工具内嵌指令不作为用户消息。 */
function projectStep(row, calls, entries) {
  const { step_index: index, type, created_at: time, content, model } = row
  const emit = update => entries.push(replayEntry(update, time))
  function text(sessionUpdate, value) {
    if (typeof value === 'string' && value) emit({ sessionUpdate, content: { type: 'text', text: value },
      messageId: String(index), ...(model && { _meta: { modelId: model } }) })
  }
  if (type === 'USER_INPUT') {
    calls.length = 0
    text('user_message_chunk', userText(content ?? ''))
  } else if (type === 'PLANNER_RESPONSE') {
    text('agent_thought_chunk', row.thinking)
    text('agent_message_chunk', content)
    // 同批工具的 GENERIC 步骤按调用顺序写入，可能在下一次文件通知里才有结果。
    calls.length = 0
    for (const [position, call] of (row.tool_calls ?? []).entries()) {
      const toolCallId = index + ':' + position
      calls.push(toolCallId)
      emit({ sessionUpdate: 'tool_call', toolCallId, title: call.name, rawInput: call.args, status: 'pending' })
    }
  } else if (type === 'GENERIC' && calls.length) {
    const status = row.status === 'DONE' ? 'completed' : row.status === 'RUNNING' ? 'in_progress' : 'failed'
    emit({ sessionUpdate: 'tool_call_update', toolCallId: calls.shift(), status, rawOutput: content ?? row.error })
  }
}

/** agy 会原地重写已落盘步骤，即使 inode 不变且文件变长也不能只看尾行。
 * 校验已提交字节的摘要后只解析新增完整行，沿用旧条目对象以便订阅只发送增量。 */
export async function readAntigravityHistory(home, sessionId, previous, signal) {
  let data
  for (const path of transcripts(home, sessionId)) {
    data = await readFile(path, { signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (data) break
  }
  if (!data) return previous
  const end = data.lastIndexOf(10) + 1
  if (!end) return previous ?? { log: [] }
  const offset = previous?.offset ?? 0
  let hash = createHash('sha256')
  const append = offset && end >= offset
    && hash.update(data.subarray(0, offset)).copy().digest().equals(previous.digest)
  if (append && end === offset) return previous
  if (!append) hash = createHash('sha256')
  const extra = data.subarray(append ? offset : 0, end)
  const calls = append ? previous.calls.slice() : []
  const entries = []
  for (const line of extra.toString('utf8').split('\n')) {
    if (line) projectStep(JSON.parse(line), calls, entries)
  }
  const log = append ? entries.length ? previous.log.concat(entries) : previous.log : entries
  return { offset: end, digest: hash.update(extra).digest(), log, calls,
    info: log.length ? { updatedAt: new Date(log.at(-1).time).toISOString() } : undefined }
}
