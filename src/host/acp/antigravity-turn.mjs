import { antigravityBaseline, antigravityError, antigravityOutcome } from './antigravity-outcome.mjs'
import { antigravityActivity, inputText } from './antigravity-usage.mjs'
import { readAntigravityHistory } from './antigravity-history.mjs'
import { antigravityTasks } from './antigravity-tasks.mjs'

const settled = new Set(['completed', 'failed', 'cancelled'])
const isReply = type => type === 'agent_message_chunk' || type === 'agent_message'

/** 一个 DSH 轮次可有多个在途 prompt，后台唤醒又可能没有对应的 prompt。所有回调只归本轮。 */
export class AntigravityTurn {
  #sessionId
  #home
  #baseline
  #log
  #inputs = []
  #notify
  #finish
  #pending = 0
  #result
  #history
  #diagnostic
  #diagnosticStep = -1
  #silent
  #verify
  #waiting = false
  #blocked = false
  #cancelled = false
  #checking = false
  #answered = false
  #answer = ''
  #tools = new Map()
  #unlinked = false
  tasks = []
  #awaitingWake = false
  #wakeStep = -1
  #wakeAnswer
  #usageBoundary = false
  #replyStep
  #scheduledReply
  #resumedAfter = -1

  constructor(sessionId, home, log, notify, finish) {
    this.#sessionId = sessionId
    this.#home = home
    this.#baseline = antigravityBaseline(home, sessionId)
    this.#log = log
    this.#notify = notify
    this.#finish = finish
  }

  get progress() {
    if (this.#blocked || this.#cancelled) return
    if (this.#diagnostic) return this.#diagnostic
    if (this.tasks.some(task => !task.scheduled)) return { kind: 'background' }
    if (this.#awaitingWake) return { kind: 'finishing' }
    if (this.tasks.length && this.#scheduledReply === this.#history.stepCount
      && (this.#history.status === 'idle' || this.#history.progress?.kind === 'scheduled')
      && !this.#openTools(true)) return { kind: 'scheduled' }
    if (this.#waiting) return { kind: 'waiting' }
  }

  send(content) {
    this.#pending++
    this.#inputs.push(inputText(content))
    this.#answer = ''
    this.#advance()
  }

  #advance() {
    clearTimeout(this.#silent)
    clearTimeout(this.#verify)
    // 新一轮定时唤醒可能没有工具分隔，甚至连续给出相同的答案。旧步骤不能签收新回复。
    if (this.#scheduledReply != null) {
      this.#resumedAfter = this.#scheduledReply
      this.#scheduledReply = undefined
      this.#answer = ''
    }
    this.#waiting = this.#usageBoundary = false
    this.#diagnostic = undefined
    if (this.#blocked || this.#cancelled) return
    this.#silent = setTimeout(() => {
      this.#waiting = true
      this.#notify()
    }, 60_000)
    this.#silent.unref()
  }

  permission(pending) {
    this.#blocked = pending
    this.#advance()
    if (!pending) this.#settle()
  }

  /** 取消已收到回执但仍在等后台唤醒的轮次时，没有第二个 prompt 响应可等。 */
  cancel() {
    this.#cancelled = true
    this.#advance()
    if (!this.#pending) this.#finish({ stopReason: 'cancelled' })
  }

  diagnostic(value) {
    this.#advance()
    this.#diagnostic = value
  }

  update(update) {
    const { sessionUpdate: kind, content, toolCallId } = update
    if (isReply(kind)) {
      const text = kind === 'agent_message' ? inputText(content) : content?.type === 'text' ? content.text : ''
      const visible = text.trim() || (Array.isArray(content) ? content : [content]).some(block => block?.type && block.type !== 'text')
      // 已核对完整回复后，末尾单独到达的空白分片不能唤醒定时等待。
      if (this.#scheduledReply != null && !visible) return
      const boundary = this.#usageBoundary
      this.#advance()
      this.#answer = kind === 'agent_message' ? text : this.#answer + text
      this.#matchScheduledReply()
      if (visible) {
        this.#answered = true
        if (this.#awaitingWake && this.tasks.every(task => task.scheduled) && this.#matchesReply()) {
          this.#awaitingWake = false
          this.#settle()
          if (!this.#finish) return
        }
      }
      // agy 的 usage_update 可早于同一批文字，也可在最后一段文字之后。
      if (boundary) this.#scheduleVerification()
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.#advance()
      const tool = this.#tools.get(toolCallId) ?? {}
      tool.name = update.name ?? tool.name
      tool.status = update.status ?? tool.status
      tool.input = update.rawInput ?? update.args ?? tool.input
      // schedule 仅在计划退出时更新工具。run_command 的 completed 也可能只是后台启动成功。
      if (settled.has(tool.status) && (tool.name === 'schedule'
        || tool.name === 'run_command' && Number.isSafeInteger(update.rawOutput?.exit_code))) {
        tool.exited = true
        if (tool.job && !tool.job.result) {
          this.tasks = this.tasks.filter(task => task.id !== tool.job.id)
          if (!this.#pending) {
            // 主回执已到，退出码只结算工具，仍等后台唤醒后的回复。
            this.#awaitingWake = true
            this.#wakeAnswer = ''
          }
        }
      }
      this.#tools.set(toolCallId, tool)
      this.#answered = true
      this.#answer = ''
      // 一组并行调用要等最后一个 ACP 工具到达才能按顺序配对，原生日志可能已经写完。
      if (this.#unlinked && kind === 'tool_call') {
        this.observe(this.#history, antigravityActivity(this.#history, this.#log))
      }
      if (settled.has(tool.status)) this.#settle()
    } else if (kind === 'usage_update' && update.used > 0) {
      this.#scheduleVerification()
      if (!this.#answer.trim() || this.#awaitingWake && this.#wakeAnswer === this.#answer) return
      this.#awaitingWake = false
      this.#settle()
    } else if (['agent_thought_chunk', 'agent_thought', 'plan', 'compaction_update'].includes(kind)) {
      this.#advance()
      if (kind === 'plan' || kind === 'compaction_update') this.#answered = true
    }
  }

  // 本地步骤号和 ACP 工具 ID 不同，沿用计量时已核实的调用顺序。原生回执到达后优先显示原始结果。
  #linkJobs(jobs, calls) {
    this.#unlinked = false
    const byId = new Map()
    const byStep = new Map(calls?.map(call => [call.step, call.tools]))
    for (const job of jobs.values()) {
      const [step, position] = job.toolCallId.split(':')
      const id = byStep.get(Number(step))?.[position]
      const tool = this.#tools.get(id)
      if (!tool) {
        this.#unlinked = true
        // 定时器到期后日志仍保留启动行，在线只跟随已关联的 ACP 调用。
        if (job.schedule) jobs.delete(job.id)
        continue
      }
      const command = job.kind === 'task' ? tool.input?.CommandLine : tool.input?.Role || tool.input?.TypeName
      if ((command && command !== job.command) || (tool.exited && !job.result)) {
        jobs.delete(job.id)
        continue
      }
      byId.set(id, job)
    }
    for (const [toolCallId, tool] of this.#tools) {
      const job = byId.get(toolCallId)
      if (tool.job === job) continue
      tool.job = job
      if (!['run_command', 'schedule'].includes(tool.name) || settled.has(tool.status)) continue
      // 状态覆盖可随文件改写撤回，不伪造 ACP 的工具完成事件。
      const task = job && { id: job.id, status: job.result?.status, output: job.result?.rawOutput }
      this.#log.push({ kind: 'agyTask', time: Date.now(), toolCallId, task })
    }
  }

  /** 文件只补本轮的状态。按同一份输入和工具序列关联，不把日志正文复制进 ACP。 */
  observe(history, { currentInputs, latest }) {
    if (!this.#finish) return
    this.#history = history
    const after = this.#baseline?.index ?? -1
    const matches = id => currentInputs?.has(id) && Number(id) > after
    const jobs = new Map()
    if (currentInputs) for (const [id, job] of history.jobs) {
      if (!matches(job.input)) continue
      jobs.set(id, job)
    }
    this.#linkJobs(jobs, latest)
    this.tasks = antigravityTasks(jobs)
    // 唤醒通知可能先于首个 ACP 分片。此时就撤销上次等待的静默计时。
    if (this.#scheduledReply != null && history.waking) this.#advance()
    let wake = -1
    for (const job of jobs.values()) if (job.result && job.wake != null) wake = Math.max(wake, job.wake)
    if (wake !== this.#wakeStep) {
      // 文件与 ACP 到达顺序不定。收到唤醒时只能用它之后的模型步骤核对已经显示的文字。
      this.#wakeStep = wake
      this.#wakeAnswer = this.#answer
      this.#awaitingWake = wake >= 0
      this.#advance()
    }
    if (this.#awaitingWake && this.#matchesReply()) this.#awaitingWake = false
    this.#matchScheduledReply()
    if (matches(history?.input) && history.progress?.kind === 'retry') {
      this.#report(history.stepCount - (history.progress === history.diagnostic ? 1 : 0), history.progress)
    } else if (matches(history?.input) && history.diagnostic?.kind === 'failure') {
      this.#report(history.stepCount - 1, history.diagnostic)
    } else this.checkDiagnostics()
    if (matches(history?.input) && !history.awaitingReply && this.#answer.trim() && this.#replyStep !== history.stepCount) {
      this.#replyStep = history.stepCount
      this.#scheduleVerification()
    }
    this.#settle()
  }

  // 数据库先于日志报告重试时只核对最后一个步骤，不因 WAL 变化重复扫描整份聊天。
  checkDiagnostics() {
    const step = this.#outcome(false)
    if (step?.step >= (this.#history?.stepCount ?? 0)) return this.#report(step.step, step.diagnostic)
    if (this.#diagnosticStep < 0 || this.#history?.diagnostic) return false
    this.#diagnostic = undefined
    this.#diagnosticStep = -1
    return true
  }

  #report(step, diagnostic) {
    if (this.#diagnosticStep === step) return false
    this.diagnostic(diagnostic)
    this.#diagnosticStep = step
    return true
  }

  // 日志和 ACP 谁先到都必须等另一边确认。只读步骤库缺失时，在线计划仍由 ACP 工具持有。
  #matchScheduledReply() {
    if (this.#scheduledReply == null && this.tasks.some(task => task.scheduled)
      && this.#history.stepCount > this.#resumedAfter && this.#matchesReply()) {
      this.#scheduledReply = this.#history.stepCount
      clearTimeout(this.#silent)
      this.#waiting = false
    }
  }

  #matchesReply() {
    const history = this.#history
    if (!history?.stepCount || history.awaitingReply || history.stepCount - 1 <= this.#wakeStep) return false
    const expected = history.measurements.get(history.stepCount - 1)?.answer?.trim()
    return expected && this.#matchesText(expected)
  }

  #matchesText(expected) {
    const answer = this.#answer.trim()
    return answer === expected || answer.endsWith('\n\n' + expected)
  }

  #outcome(includeReply) {
    return antigravityOutcome(this.#home, this.#sessionId, this.#baseline, this.#inputs, includeReply)
  }

  #scheduleVerification() {
    this.#usageBoundary = true
    clearTimeout(this.#verify)
    if (!this.#home || !this.#answer.trim() || this.#blocked || this.#cancelled) return
    this.#verify = setTimeout(() => {
      if (!this.#finish || this.#blocked || this.#cancelled || this.tasks.length || this.#awaitingWake
        || this.#diagnostic || this.#openTools()) return
      // 不能把等待命令的回复、插话前的回复、含工具调用的步骤当作结尾。
      const outcome = this.#outcome(true)
      if (!outcome?.answer || !this.#matchesText(outcome.answer)) return
      const history = this.#history
      if (history?.stepCount && (history.stepCount !== outcome.step + 1 || history.status === 'running' || history.awaitingReply
        || history.measurements.get(outcome.step)?.answer?.trim() !== outcome.answer)) return
      this.#finish({ ...this.#result, stopReason: 'end_turn' })
    }, 10_000)
    this.#verify.unref()
  }

  #openTools(ignoreSchedules = false) {
    // 守护计划不会随 prompt 一起退出。仍需真正的 end_turn，不能用正文核对提前放行。
    for (const tool of this.#tools.values()) {
      if (settled.has(tool.status) || tool.job?.result) continue
      if (ignoreSchedules && tool.job?.schedule) continue
      if (!this.#pending && tool.name === 'schedule' && tool.input?.IsDaemon === true) continue
      return true
    }
    return false
  }

  reply(result) {
    if (!this.#finish) return
    this.#pending--
    if (!this.#result || this.#result.stopReason === 'end_turn' && (result.usage || result.stopReason !== 'end_turn')) {
      this.#result = result
    }
    if (this.#cancelled) return this.#finish({ stopReason: 'cancelled' })
    if (this.#pending) return
    if (this.#result.error || this.#result.stopReason !== 'end_turn') return this.#finish(this.#result)
    const background = [...this.#tools.values()].some(tool => ['run_command', 'invoke_subagent'].includes(tool.name))
    if (background && this.#home) {
      // 短工具的 prompt 回执可能先于文件监听的合批通知到达。
      const previous = this.#history
      this.#checking = true
      void readAntigravityHistory(this.#home, this.#sessionId, previous).catch(() => previous).then(history => {
        if (!this.#finish) return
        this.#checking = false
        if (this.#history === previous) this.observe(history, antigravityActivity(history, this.#log))
        else this.#settle()
        if (this.#finish) this.#notify()
      })
    } else this.#settle()
  }

  #settle() {
    if (!this.#finish || this.#pending || !this.#result || this.#checking) return
    if (this.#cancelled) return this.#finish({ stopReason: 'cancelled' })
    const diagnostic = this.#diagnostic ?? (!this.#answered && this.#outcome(false)?.diagnostic)
    if (diagnostic?.kind === 'failure') return this.#finish({ ...this.#result, ...antigravityError(diagnostic.reason) })
    if (this.#blocked || this.tasks.length || this.#awaitingWake || this.#openTools()) return
    if (!this.#answered && !this.#inputs[0].startsWith('/')) {
      return this.#finish({ ...this.#result, ...antigravityError('empty') })
    }
    this.#finish(this.#result)
  }

  dispose() {
    clearTimeout(this.#silent)
    clearTimeout(this.#verify)
    // 丢失回执的 SDK Promise 可能继续存在，不能因此保留整份历史和浏览器订阅。
    this.#notify = this.#finish = this.#log = this.#history = undefined
    this.#tools.clear()
  }
}
