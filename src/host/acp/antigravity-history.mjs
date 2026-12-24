import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { acpAgentBrand } from '../../shared/acp-presets.js'
import { watchNativeFiles } from '../history-watch.mjs'
import { replayEntry } from './history-read.mjs'
import { antigravityDiagnostic, antigravityError, antigravityInactiveTasks, antigravityOutcome,
  antigravityParentSteps, antigravityPendingStep, antigravityTimings } from './antigravity-outcome.mjs'
import { antigravityLaunch, antigravityMessage, antigravityNotification, antigravityTasks } from './antigravity-tasks.mjs'
import { antigravityDirectories, decodeAntigravitySummary, runningSummary } from './antigravity-directory.mjs'
import { antigravityAnswers, antigravityQuestions } from './antigravity-questions.mjs'
import { projectAntigravityArtifacts } from './antigravity-artifacts.mjs'

/** 只解析本机 agy 的数据目录。CLI 自身的日志目录 cli_dir_name 不影响会话库。 */
export function antigravityPaths({ command, args = [], env = {} }) {
  if (acpAgentBrand(command) !== 'antigravity' || args[0] !== 'acp') return
  return antigravityDirectories(args.slice(1), env, true)
}

export function antigravityHome(config) {
  return antigravityPaths(config)?.home
}

// 进程退出后锁文件仍存在。只检查已存在的文件，不创建、删除或长期占用锁。
async function lockHeld(path) {
  const file = await open(path, 'r').catch(error => {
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

/** 最后一个终端分离会释放 presence 锁，但 agy server 仍能生成回复或等待审批。
 * 共享目录也会记录 ACP 自己的在途轮次，不能因此阻止本连接的插话和队列操作。 */
export async function terminalOwnsSession(home, sessionId, localTurn = false) {
  if (!home || process.platform === 'win32') return false
  if (await lockHeld(join(home, 'presence', sessionId + '.lock'))) return true
  if (localTurn || !await lockHeld(join(home, 'daemon', 'cli-server.lock'))) return false
  // 摘要可能落后，另一个终端打开 Agent View 还可能清空运行标记。
  return runningSummary(sessionSummary(home, sessionId)) || Boolean(antigravityPendingStep(home, sessionId))
}

function transcripts(home, sessionId) {
  const logs = join(home, 'brain', sessionId, '.system_generated', 'logs')
  return [join(logs, 'transcript_full.jsonl'), join(logs, 'transcript.jsonl')]
}

export function sessionSummary(home, sessionId) {
  try {
    using db = new DatabaseSync(join(home, 'conversation_summaries.db'), { readOnly: true })
    return db.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(sessionId)
  } catch {
    // 旧版没有摘要库或正在替换文件时，仍可按 transcript 的模型回复判断。
  }
}

// IDLE 只描述当前推理循环。旧版摘要表可能没有 not_fully_idle，缺少该列时仍核对步数。
function idleSummary(row, stepCount, parent) {
  if (!row || (parent ? row.parent_conversation_id !== parent : row.step_count !== stepCount)) return
  if (runningSummary(row)) return false
  if (row.status === 'CASCADE_RUN_STATUS_IDLE') return true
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
    const database = join(home, 'conversations', sessionId + '.db')
    watchNativeFiles([database, database + '-wal'], () => schedule(false, true), watcher.signal)
    let targets = paths
    while (!watchNativeFiles(targets, schedule, watcher.signal, schedule)) {
      const parent = dirname(targets[0])
      if (parent === home || parent === targets[0]) break
      targets = [parent]
    }
  }
  let transcriptChanged = false
  let databaseChanged = false
  let nextTranscriptRead = 0
  function schedule(changed = true, database = false) {
    if (signal.aborted) return
    // 仅摘要或步骤库变更不需要校验日志。正文也有变化时，共用下一次完整校验。
    if (changed && !transcriptChanged && timer) {
      clearTimeout(timer)
      timer = undefined
    }
    transcriptChanged ||= changed
    databaseChanged ||= database
    dirty = true
    if (timer || reading) return
    // 首次仍按 50 ms 合批，连续写入时每秒至多核对四次旧前缀。新通知不推迟已定的读取。
    const delay = transcriptChanged ? Math.max(50, nextTranscriptRead - performance.now()) : 50
    timer = setTimeout(async () => {
      timer = undefined
      reading = true
      dirty = false
      const changed = transcriptChanged
      const database = databaseChanged
      transcriptChanged = databaseChanged = false
      if (changed) {
        nextTranscriptRead = performance.now() + 250
        bind()
      }
      // 在途读取可能已取到旧文件的末尾。收到后续通知时再补读一次。
      try { await refresh(changed, database) } catch { /* 保留上次完整快照，下一次通知继续。 */ }
      reading = false
      if (dirty) schedule(false)
    }, delay)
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
  const { update: call, questions, step } = state.calls.shift()
  // 唤醒后可能只调用工具。整批回执到齐后允许摘要确认空闲，唤醒前发起的迟到工具不算回复。
  if (state.wakeStep != null && step > state.wakeStep && !state.calls.length && row.status === 'DONE') {
    state.wakeStep = undefined
  }
  const { toolCallId, title, rawInput } = call
  const status = row.status === 'DONE' ? 'completed' : row.status === 'RUNNING' ? 'in_progress'
    : row.status === 'CANCELED' ? 'cancelled' : 'failed'
  const result = { sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput: row.content ?? row.error }
  if (title === 'update_steps' && status === 'completed') {
    const todos = planItems(rawInput?.steps)
    if (todos) {
      state.hasPlan = todos.length > 0
      emit({ ...result, todos })
      emit({ sessionUpdate: 'plan', entries: todos })
      return
    }
  }
  const job = antigravityLaunch(sessionId, row, call)
  if (job) {
    const label = job.kind === 'task' ? rawInput?.toolSummary : job.command
    state.jobs.set(job.id, { ...job, input: state.input, label, step: row.step_index, time: Date.parse(row.created_at) })
    if (job.schedule) {
      result.rawInput = { ...rawInput, run_in_background: true }
      result.rawOutput = job.id
    } else if (job.kind === 'task') {
      if (!rawInput?.CommandLine || call.agyTruncated?.includes('CommandLine')) {
        // 保留后台配对标记，不把半截命令交给终端卡的复制操作。
        result.rawInput = { ...rawInput, run_in_background: true }
      } else {
        result.kind = 'execute'
        result.rawInput = { command: job.command, description: label || job.command, run_in_background: true }
      }
    }
  }
  if (job?.kind === 'child') result.rawOutput = { conversationId: job.id }
  const entry = emit(result)
  if (questions && status === 'completed') entry.answers = antigravityAnswers(questions, result.rawOutput)
}

// 简版把每个参数分别编码成 JSON，连文件名也包含引号。截断的字段保留原文供检查。
function compactArguments(update) {
  const args = update.rawInput
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue
    try { args[key] = JSON.parse(value) } catch {
      // 仅未闭合的简版参数会被 agy 追加标记。完整字符串可以恰好以相同的文本结尾。
      if (/[ \n]<truncated \d+ bytes>$/.test(value)) (update.agyTruncated ??= []).push(key)
    }
  }
}

/** 只转换可展示的步骤。原生 USER_INPUT 的环境附录、系统提示和工具内嵌指令不作为用户消息。 */
function projectStep(row, state, entries, sessionId, compact, parentId) {
  const { step_index: index, content, model } = row
  const message = antigravityMessage(row)
  const assignment = parentId && message?.sender === parentId && message.body
  const type = assignment ? 'USER_INPUT' : row.type
  const { calls, jobs } = state
  let time = row.created_at
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') {
    // 下一条输入确认上一轮已结束。同轮模型继续回复则说明只是个别步骤取消。
    if (type === 'USER_INPUT' && (state.cancelled || state.empty)) entries.push(state.cancelled ?? state.empty)
    state.cancelled = state.empty = undefined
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
    if (typeof value === 'string' && value) return emit({ sessionUpdate, content: { type: 'text', text: value },
      messageId: String(index), ...(model && { _meta: { modelId: model } }) })
  }
  if (type === 'ERROR_MESSAGE') {
    const diagnostic = antigravityDiagnostic(row.error ?? content, true)
    if (diagnostic) {
      state.diagnostic = diagnostic
      state.awaitingReply = diagnostic.kind === 'retry'
      if (!state.awaitingReply) emit({ sessionUpdate: 'turn_completed', ...antigravityError(diagnostic.reason) })
    }
    return
  }
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE' || type === 'GENERIC') state.diagnostic = undefined
  if (type === 'USER_INPUT') {
    state.awaitingReply = true
    state.wakeStep = undefined
    state.input = String(index)
    state.inputTime = Date.parse(time)
    calls.length = 0
    const start = !assignment && content?.startsWith('Comments on artifact URI: ') ? content.indexOf('\n<USER_REQUEST>') : -1
    const request = assignment || userText(start < 0 ? content ?? '' : content.slice(start + 1))
    const input = start < 0 ? request : [content.slice(0, start).trimEnd(), request].filter(Boolean).join('\n\n')
    state.inputText = input.trim()
    state.expectAnswer = Boolean(input.trim()) && !input.trimStart().startsWith('/')
    const entry = text('user_message_chunk', input)
    if (start >= 0) (state.artifacts ??= []).push({ entry, request })
    if (assignment) entry.agyParentId = parentId
    // 清空计划属于新轮次，不能让它的时间戳延长上一轮。
    if (state.hasPlan) {
      emit({ sessionUpdate: 'plan_removed', planId: 'plan' })
      state.hasPlan = false
    }
  } else if (type === 'PLANNER_RESPONSE') {
    state.awaitingReply = Boolean(row.tool_calls?.length || row.status === 'RUNNING' || (row.status === 'DONE' && !content))
    text('agent_thought_chunk', row.thinking)
    if (state.wakeStep != null && index > state.wakeStep && (content?.trim() || row.media?.length)) state.wakeStep = undefined
    if (content?.trim() || row.tool_calls?.length || row.media?.length) state.expectAnswer = false
    if (state.expectAnswer && row.status === 'DONE' && !row.tool_calls?.length && !state.cancelled) {
      state.awaitingReply = false
      state.empty = replayEntry({ sessionUpdate: 'turn_completed', ...antigravityError('empty') }, time)
    } else state.empty = undefined
    text('agent_message_chunk', content)
    // 同批工具的 GENERIC 步骤按调用顺序写入，可能在下一次文件通知里才有结果。
    calls.length = 0
    for (const [position, call] of (row.tool_calls ?? []).entries()) {
      const toolCallId = index + ':' + position
      const rawInput = call.args
      const update = { sessionUpdate: 'tool_call', toolCallId, title: call.name, rawInput, status: 'pending' }
      if (rawInput && typeof rawInput === 'object') {
        state.compactArgs = compact
        if (compact) compactArguments(update)
      }
      const entry = emit(update)
      if (call.name === 'ask_question') entry.questions = antigravityQuestions(rawInput)
      calls.push({ step: index, update, questions: entry.questions })
    }
  } else if (type === 'CHECKPOINT' && row.status === 'DONE') {
    emit({ sessionUpdate: 'compaction_update', status: 'completed', compactionId: String(index) })
  } else if (type === 'GENERIC') {
    // DONE 和 ERROR 都只描述单个步骤。工具返回后模型还会继续。
    state.awaitingReply = true
    if (calls.length) projectTool(row, state, sessionId, emit)
  } else if (message) {
    // 任务退出后仍需等待主模型的下一次回复。
    if (antigravityNotification(row, jobs, emit, message)) {
      state.wakeStep = Math.max(state.wakeStep ?? -1, index)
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
    state.measurements.set(index, { input: state.input, inputTime: state.inputTime, step: index, model,
      time: Number.isFinite(timestamp) ? timestamp : undefined, usage,
      ...(type === 'CHECKPOINT' ? { compaction: true } : { answer: content, tools: calls.map(entry => entry.update) }) })
  }
}

/** 只在正文变化时重读文件，摘要单独更新时复用已经发布的步骤。 */
export async function readAntigravityHistory(home, sessionId, previous, signal, changed = true, parent) {
  const next = changed ? await readAntigravitySteps(home, sessionId, previous, signal, parent) : previous
  if (!next?.stepCount) return next
  const measurements = antigravityTimings(home, sessionId, next.measurements)
  const summary = sessionSummary(home, sessionId)
  const root = !parent && !summary?.parent_conversation_id
  const raw = root && decodeAntigravitySummary(summary)
  const ordinary = root && !raw?.metadata?.battleFork && raw?.forkedFromId !== sessionId
  const forkedFromId = ordinary && raw?.forkedFromId || undefined
  const stopped = parent && summary?.killed
  const idle = idleSummary(summary, next.stepCount)
  const inactive = antigravityInactiveTasks(home, sessionId, next.jobs, idle)
  let parents
  // 官方 Web UI 重写摘要时可能清掉来源 ID。步骤库按祖先顺序保留分叉点，末项仍能界定
  // 继承用量。只恢复计量边界，不补写导航来源；有明确来源时必须按 ID 核对。
  if (ordinary && measurements?.size) parents = antigravityParentSteps(home, sessionId)
  const forkedThrough = forkedFromId ? parents?.get(forkedFromId) : parents && Array.from(parents.values()).at(-1)
  // 子智能体既可能主动发消息，也可能由服务代发 idle 通知。普通消息还须有同一父会话的空闲记录。
  let jobs = next.jobs
  for (const job of jobs.values()) {
    if (job.kind !== 'child' || job.result) continue
    const child = sessionSummary(home, job.id)
    if (child?.parent_conversation_id !== sessionId) {
      // 只有分支明确继承的子任务才排除。单凭父级不匹配不能认定任务已结束。
      if (child?.parent_conversation_id) {
        parents ??= antigravityParentSteps(home, sessionId)
        if (parents.get(child.parent_conversation_id) >= job.step) inactive.add(job.id)
      }
      continue
    }
    // kill_all 可先于子级回信。明确的停止记录独立生效，普通空闲仍须核对唤醒通知。
    if (!child.killed && (job.wake == null || !idleSummary(child, undefined, sessionId))) continue
    if (jobs === next.jobs) jobs = new Map(jobs)
    jobs.set(job.id, { ...job, result: { status: child.killed ? 'cancelled' : 'completed' } })
  }
  const tasks = stopped ? [] : antigravityTasks(jobs, inactive)
  // 执行器失败时 1.5 可能只在步骤库写 ERROR_MESSAGE。只接纳紧接当前日志的本轮错误。
  const outcome = next.awaitingReply && next.inputText && !next.cancelled
    ? antigravityOutcome(home, sessionId, { index: Number(next.input) - 1 }, [next.inputText]) : undefined
  const diagnostic = outcome?.step === next.stepCount ? outcome.diagnostic : next.diagnostic
  const parentId = summary?.parent_conversation_id || undefined
  const waking = next.wakeStep != null
  const active = !stopped && (tasks.length || diagnostic?.kind === 'retry' || (diagnostic?.kind !== 'failure'
    && ((waking && !next.cancelled) || (idle == null ? next.awaitingReply : !idle))))
  const status = active ? 'running' : 'idle'
  // 只有摘要确认的结束仍可撤回。不能把临时条目写进下一次增量的前缀。
  const openLog = next.openLog ?? next.log
  let end = next.cancelled ?? next.empty
  if (diagnostic?.kind === 'failure' && diagnostic !== next.diagnostic) {
    end = replayEntry({ sessionUpdate: 'turn_completed', ...antigravityError(diagnostic.reason) }, openLog.at(-1)?.time)
  }
  // not_fully_idle 也会被定时器本身置位。仅在本次模型回复确已完成时让前台显示空闲，
  // 保留 running 让原生服务、订阅和投递继续跟随该轮。
  let progress = active ? diagnostic : undefined
  if (active && !progress) {
    if (tasks.some(task => !task.scheduled)) progress = { kind: 'background' }
    else if (tasks.length) {
      if (!waking && !next.awaitingReply && measurements.get(next.stepCount - 1)?.answer?.trim()
        && !(summary?.step_count === next.stepCount && summary.status === 'CASCADE_RUN_STATUS_RUNNING')
        && !antigravityPendingStep(home, sessionId)) progress = { kind: 'scheduled' }
    } else if (waking) progress = { kind: 'finishing' }
  }
  const ending = !active && end
  if (next === previous && measurements === next.measurements && next.status === status && jobs === next.jobs && parentId === next.toolLabels?.parentId
    && forkedFromId === next.forkedFromId && forkedThrough === next.forkedThrough
    && isDeepStrictEqual(tasks, next.tasks) && isDeepStrictEqual(progress, next.progress)
    && Boolean(ending) === (next.log !== openLog)
    && (!ending || ending.update.error === next.log.at(-1)?.update?.error)) return next
  const log = ending ? openLog.concat(ending) : openLog
  // 管理和发信发生在启动之后，任务结束仍要能回看。只带显示名称，不附带命令和委派正文。
  const toolLabels = parentId || jobs.size ? { parentId, jobs: Object.fromEntries(
    [...jobs.values()].filter(job => typeof job.label === 'string' && job.label).map(job => [job.id, job.label])) } : undefined
  return { ...next, measurements, jobs, tasks, status, log, openLog, progress, toolLabels, waking, forkedFromId, forkedThrough }
}

/** agy 会原地重写已落盘步骤，即使 inode 不变且文件变长也不能只看尾行。
 * 校验已提交字节的摘要后只解析新增完整行，沿用旧条目对象以便订阅只发送增量。 */
async function readAntigravitySteps(home, sessionId, previous, signal, parent) {
  for (const [index, path] of transcripts(home, sessionId).entries()) {
    signal?.throwIfAborted()
    await using file = await open(path, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (file) return await scanSteps(file, home, sessionId, index !== 0, previous, signal, parent)
  }
  if (!parent) return previous
}

// 每次只保留一个读缓冲区和当前跨块行。半行不进入摘要，追加后按原始字节从行首重读。
async function scanSteps(file, home, sessionId, compact, previous, signal, parent) {
  const { size } = await file.stat()
  if (!size) return { log: [] }
  const buffer = Buffer.allocUnsafe(Math.min(size, 512 * 1024))
  let position = 0
  async function readTo(end) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position)
    position += bytesRead
    return buffer.subarray(0, bytesRead)
  }

  // 两种日志中相同的 JSON 字符串可能分别是编码后的参数和字面量。纯消息前缀仍可复用。
  const offset = previous?.offset <= size && (previous.compactArgs ?? compact) === compact ? previous.offset : 0
  let hash = createHash('sha256')
  while (position < offset) {
    const chunk = await readTo(offset)
    if (!chunk.length) return previous
    hash.update(chunk)
  }
  const append = offset && hash.copy().digest().equals(previous.digest)
  if (append && size === offset) return previous
  if (offset && !append) {
    position = 0
    hash = createHash('sha256')
  }
  const state = append ? { calls: previous.calls.slice(), jobs: new Map(previous.jobs), compactArgs: previous.compactArgs,
    input: previous.input, inputTime: previous.inputTime, inputText: previous.inputText, expectAnswer: previous.expectAnswer, diagnostic: previous.diagnostic, empty: previous.empty,
    measurements: new Map(previous.measurements),
    wakeStep: previous.wakeStep, awaitingReply: previous.awaitingReply, hasPlan: previous.hasPlan, cancelled: previous.cancelled }
    : { calls: [], jobs: new Map(), measurements: new Map() }
  const entries = []
  const parts = []
  let end = position
  let stepCount = append ? previous.stepCount : 0
  while (position < size) {
    const chunk = await readTo(size)
    if (!chunk.length) return previous
    let start = 0
    for (let newline; (newline = chunk.indexOf(10, start)) !== -1; start = newline + 1) {
      const part = chunk.subarray(start, newline + 1)
      const line = parts.length ? Buffer.concat([...parts, part]) : part
      parts.length = 0
      end += line.length
      hash.update(line)
      if (line.length === 1) continue
      const row = JSON.parse(line.toString('utf8'))
      // 并行写入会在高序号之后补写旧行。按已读到的最大步号核对摘要和下一条原生错误。
      stepCount = Math.max(stepCount, row.step_index + 1)
      projectStep(row, state, entries, sessionId, compact, parent)
    }
    if (start < chunk.length) parts.push(Buffer.from(chunk.subarray(start)))
  }
  if (!end || append && end === offset) return previous ?? { log: [] }
  if (state.artifacts) {
    projectAntigravityArtifacts(home, sessionId, state.artifacts)
    delete state.artifacts
  }
  const prefix = previous?.openLog ?? previous?.log
  const log = append ? entries.length ? prefix.concat(entries) : prefix : entries
  return { ...state, offset: end, digest: hash.digest(), log, stepCount,
    info: log.length ? { updatedAt: new Date(log.at(-1).time).toISOString() } : undefined }
}
