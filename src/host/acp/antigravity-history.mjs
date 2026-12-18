import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { acpAgentBrand } from '../../shared/acp-presets.js'
import { watchNativeFiles } from '../history-watch.mjs'
import { replayEntry } from './history-read.mjs'
import { antigravityAnswers, antigravityQuestions } from './antigravity-questions.mjs'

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

// IDLE 只描述当前推理循环。旧版摘要表可能没有 not_fully_idle，缺少该列时仍核对步数。
function idleSummary(home, sessionId, stepCount) {
  try {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    const row = db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
    if (row?.step_count !== stepCount) return
    if (row.not_fully_idle || row.status === 'CASCADE_RUN_STATUS_RUNNING') return false
    if (row.status === 'CASCADE_RUN_STATUS_IDLE') return true
  } catch {
    // 旧版没有摘要库或正在替换文件时，仍可按 transcript 的模型回复判断。
  }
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
  let transcriptChanged = false
  function schedule(changed = true) {
    if (signal.aborted) return
    transcriptChanged ||= changed
    dirty = true
    if (timer || reading) return
    timer = setTimeout(async () => {
      timer = undefined
      reading = true
      dirty = false
      const changed = transcriptChanged
      transcriptChanged = false
      if (changed) bind()
      // 在途读取可能已取到旧文件的末尾。收到后续通知时再补读一次。
      try { await refresh(changed) } catch { /* 保留上次完整快照，下一次通知继续。 */ }
      reading = false
      if (dirty) schedule()
    }, 50)
  }
  bind()
  // 停止或中断时可能只有摘要落盘。共享库的写入不触发正文重读。
  const index = join(home, 'conversation_summaries.db')
  watchNativeFiles([index, index + '-wal'], () => schedule(false), signal)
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

// 通知可能是超时提醒或子 Agent 消息。只认原任务自己发出的结束通知，不回显系统正文。
function finishTask(content, tasks) {
  const header = /^(?:[^\n]*\n\s*)?<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=(.*)/.exec(content)
  if (!header || !tasks.has(header[1])) return
  const message = /^Task id "([^"]+)" (finished|was canceled) with result:$/.exec(header[2])
  if (!message || message[1] !== header[1]) return
  const [, id, outcome] = message
  const task = tasks.get(id)
  tasks.delete(id)
  const exit = /\nDuration: [\dhms. ]+\r?\nCommand exited with code (-?\d+)\./.exec(content)
  const status = outcome === 'was canceled' ? 'cancelled' : exit && exit[1] !== '0' ? 'failed' : 'completed'
  return { sessionUpdate: 'tool_call_update', toolCallId: task.toolCallId, status,
    rawOutput: exit?.[0].trim() ?? 'Task id "' + id + '" ' + outcome }
}

// transcript.jsonl 将复合参数编码成字符串，截断时只能保留上次确认的整份计划。
function planItems(steps) {
  if (typeof steps === 'string') {
    try { steps = JSON.parse(steps) } catch { return }
  }
  if (!Array.isArray(steps) || !steps.every(step => typeof step?.title === 'string'
    && ['pending', 'in_progress', 'done'].includes(step.status))) return
  return steps.map(({ title, status }) => ({ content: title, status: status === 'done' ? 'completed' : status }))
}

/** 计划提交成功后再替换清单。后台命令的启动回执与任务退出分别落盘。 */
function projectTool(row, state, sessionId, emit) {
  const { update: { toolCallId, title, rawInput }, questions } = state.calls.shift()
  const status = row.status === 'DONE' ? 'completed' : row.status === 'RUNNING' ? 'in_progress'
    : row.status === 'CANCELED' ? 'cancelled' : 'failed'
  const result = { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput: row.content ?? row.error }
  if (title === 'update_steps' && status === 'completed') {
    const todos = planItems(rawInput?.steps)
    if (todos) {
      state.hasPlan = todos.length > 0
      emit({ ...result, title: 'todo_write', rawInput: { todos } })
      emit({ sessionUpdate: 'plan', entries: todos })
      return
    }
  } else if (title === 'run_command' && status === 'in_progress') {
    const id = /^(?:Created At: [^\n]+\n)?Tool is running as a background task with task id: (\S+)/.exec(row.content)?.[1]
    if (id === sessionId + '/task-' + row.step_index) {
      const command = rawInput?.CommandLine
      state.background.set(id, { toolCallId, command: command || rawInput?.toolSummary })
      result.title = 'bash'
      result.rawInput = { command, description: rawInput?.toolSummary || command, run_in_background: true }
    }
  }
  const entry = emit(result)
  if (questions && status === 'completed') entry.answers = antigravityAnswers(questions, result.rawOutput)
}

// 简版把每个参数分别编码成 JSON，连文件名也包含引号。截断的字段保留原文供检查。
function compactArguments(args) {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue
    try { args[key] = JSON.parse(value) } catch { /* 旧记录的普通文本或不完整的 JSON。 */ }
  }
  return args
}

/** 只转换可展示的步骤。原生 USER_INPUT 的环境附录、系统提示和工具内嵌指令不作为用户消息。 */
function projectStep(row, state, entries, sessionId, compact) {
  const { step_index: index, type, content, model } = row
  const { calls, background } = state
  let time = row.created_at
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') {
    // 下一条输入确认上一轮已结束。同轮模型继续回复则说明只是个别步骤取消。
    if (type === 'USER_INPUT' && state.cancelled) entries.push(state.cancelled)
    state.cancelled = undefined
  }
  if (row.status === 'CANCELED' && (type === 'GENERIC' || type === 'PLANNER_RESPONSE')) {
    // agy 的 created_at 是步骤开始时间。只读原生工具回执头，不能从命令输出推断取消。
    if (type === 'GENERIC') {
      const completed = /^Created At: \S+\r?\nCompleted At: (\S+)/.exec(content)?.[1]
      if (Number.isFinite(Date.parse(completed))) time = completed
    }
    state.cancelled = replayEntry({ sessionUpdate: 'turn_completed', stopReason: 'cancelled' }, time)
  }
  const emit = update => {
    const entry = replayEntry(update, time)
    entries.push(entry)
    return entry
  }
  function text(sessionUpdate, value) {
    if (typeof value === 'string' && value) emit({ sessionUpdate, content: { type: 'text', text: value },
      messageId: String(index), ...(model && { _meta: { modelId: model } }) })
  }
  if (type === 'USER_INPUT') {
    state.awaitingReply = true
    state.input = String(index)
    calls.length = 0
    text('user_message_chunk', userText(content ?? ''))
    // 清空计划属于新轮次，不能让它的时间戳延长上一轮。
    if (state.hasPlan) {
      emit({ sessionUpdate: 'plan_removed', planId: 'plan' })
      state.hasPlan = false
    }
  } else if (type === 'PLANNER_RESPONSE') {
    state.awaitingReply = Boolean(row.tool_calls?.length || row.status === 'RUNNING' || (row.status === 'DONE' && !content))
    text('agent_thought_chunk', row.thinking)
    text('agent_message_chunk', content)
    // 同批工具的 GENERIC 步骤按调用顺序写入，可能在下一次文件通知里才有结果。
    calls.length = 0
    for (const [position, call] of (row.tool_calls ?? []).entries()) {
      const toolCallId = index + ':' + position
      const rawInput = compact && call.args && typeof call.args === 'object' ? compactArguments(call.args) : call.args
      const update = { sessionUpdate: 'tool_call', toolCallId, title: call.name, rawInput, status: 'pending' }
      const entry = emit(update)
      if (call.name === 'ask_question') entry.questions = antigravityQuestions(rawInput)
      calls.push(entry)
    }
  } else if (type === 'CHECKPOINT' && row.status === 'DONE') {
    emit({ sessionUpdate: 'compaction_update', status: 'completed', compactionId: String(index) })
  } else if (type === 'GENERIC') {
    // DONE 和 ERROR 都只描述单个步骤。工具返回后模型还会继续。
    state.awaitingReply = true
    if (calls.length) projectTool(row, state, sessionId, emit)
  } else if (type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM') {
    const update = finishTask(content, background)
    if (update) {
      emit(update)
      // 通知会唤醒模型。即使最后一条后台命令已经退出，仍需等下一次回复。
      state.awaitingReply = true
    }
  }
  // 一次响应可同时产生文字和多个工具。计量只跟随原生步骤，不随展示条目复制。
  if (state.input != null && (type === 'PLANNER_RESPONSE' || type === 'CHECKPOINT')
    && row.status !== 'RUNNING' && Number.isSafeInteger(index)) {
    const { input_tokens: inputTokens, cache_read_tokens: cachedReadTokens, output_tokens: outputTokens } = row
    const usage = inputTokens != null && outputTokens != null ? { inputTokens, cachedReadTokens, outputTokens } : undefined
    if (type === 'CHECKPOINT' && !usage) return
    const timestamp = Date.parse(time)
    state.measurements.set(index, { input: state.input, step: index, time: Number.isFinite(timestamp) ? timestamp : undefined, usage,
      ...(type === 'CHECKPOINT' ? { compaction: true } : { answer: content, tools: calls.map(entry => entry.update) }) })
  }
}

/** 只在正文变化时重读文件，摘要单独更新时复用已经发布的步骤。 */
export async function readAntigravityHistory(home, sessionId, previous, signal, changed = true) {
  const next = changed ? await readAntigravitySteps(home, sessionId, previous, signal) : previous
  // 其他 agy 进程可能把同一步数的摘要改写成完全空闲。原生后台任务的生命周期优先。
  if (!next?.stepCount || next.background.size) return next
  const idle = idleSummary(home, sessionId, next.stepCount)
  const status = idle == null ? next.status : idle ? 'idle' : 'running'
  if (next === previous && status === next.status) return next
  // 摘要可被后来的运行信号纠正。临时补出的结束事件不写入下一次增量解析的前缀。
  const openLog = next.openLog ?? next.log
  if (status === 'idle' && next.cancelled) return { ...next, status, openLog, log: openLog.concat(next.cancelled) }
  return status === next.status ? next : { ...next, status, log: openLog }
}

/** agy 会原地重写已落盘步骤，即使 inode 不变且文件变长也不能只看尾行。
 * 校验已提交字节的摘要后只解析新增完整行，沿用旧条目对象以便订阅只发送增量。 */
export async function readAntigravitySteps(home, sessionId, previous, signal) {
  let data
  let compact = false
  for (const path of transcripts(home, sessionId)) {
    data = await readFile(path, { signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (data) break
    compact = true
  }
  if (!data) return previous
  const end = data.lastIndexOf(10) + 1
  if (!end) return data.length ? previous ?? { log: [] } : { log: [] }
  const offset = previous?.offset ?? 0
  let hash = createHash('sha256')
  const append = offset && end >= offset
    && hash.update(data.subarray(0, offset)).copy().digest().equals(previous.digest)
  if (append && end === offset) return previous
  if (!append) hash = createHash('sha256')
  const extra = data.subarray(append ? offset : 0, end)
  const state = append ? { calls: previous.calls.slice(), background: new Map(previous.background),
    input: previous.input, measurements: new Map(previous.measurements),
    awaitingReply: previous.awaitingReply, hasPlan: previous.hasPlan, cancelled: previous.cancelled }
    : { calls: [], background: new Map(), measurements: new Map() }
  const entries = []
  let stepCount
  for (const line of extra.toString('utf8').split('\n')) {
    if (!line) continue
    const row = JSON.parse(line)
    stepCount = row.step_index + 1
    projectStep(row, state, entries, sessionId, compact)
  }
  const prefix = previous?.openLog ?? previous?.log
  const log = append ? entries.length ? prefix.concat(entries) : prefix : entries
  const tasks = Array.from(state.background, ([id, { command }]) => ({ kind: 'task', id, command, canStop: false }))
  const status = state.awaitingReply || tasks.length ? 'running' : 'idle'
  return { ...state, offset: end, digest: hash.update(extra).digest(), log, tasks, status, stepCount,
    info: log.length ? { updatedAt: new Date(log.at(-1).time).toISOString() } : undefined }
}
