import { createHash, randomUUID } from 'node:crypto'
import { methods } from '@agentclientprotocol/sdk'
import { AcpHostError, publicAcpError } from './errors.mjs'
import { acpCommands, grokSessionModels, sessionOptions, setSessionOption } from './extensions.mjs'
import { grokApproval, requestGrokApproval } from './grok-approval.mjs'
import { cancelledInteraction, PendingInteractions } from './interactions.mjs'
import { antigravityQuestions, restoreAntigravityAnswers } from './antigravity-questions.mjs'
import { restoreAntigravityArtifacts } from './antigravity-artifacts.mjs'
import { AntigravityTurn } from './antigravity-turn.mjs'
import { antigravityDiagnostic, antigravityError } from './antigravity-outcome.mjs'
import { antigravityActivity, restoreAntigravityFailures } from './antigravity-usage.mjs'
import { AcpQueue, sendAcpPrompt, turnFailure } from './turns.mjs'
import { liveTasks } from './managed-tasks.mjs'
import { acpManagement } from './management.mjs'
import { acpAnswerUpdate, acpHistoryTurns, canResumeSession, compactTerminalOutputs } from '../../shared/acp-history.js'
import { optionChoices } from '../../shared/acp-presets.js'

function contentDigest(content) {
  return createHash('sha256').update(JSON.stringify(content)).digest('hex')
}

export function acpSessionInfo({ sessionId, cwd, title, updatedAt, archived, running, worktree, model, additionalDirectories, blank, firstPromptId, pinned, unread, readThrough, idle }) {
  const info = { sessionId, cwd }
  for (const [key, value] of Object.entries({ title, updatedAt, archived, running, worktree, model, additionalDirectories, blank, firstPromptId, pinned, unread, readThrough, idle })) {
    if (value != null) info[key] = value
  }
  return info
}

/** 保存单个 Agent 会话的展示状态和服务已接收的提交 ID。历史重连后以原生重放为准。 */
export class AcpSession {
  info
  transport
  created = false
  recoveryGeneration = 0
  capabilities = {}
  nativeInputs
  #native
  #queue = new AcpQueue()
  #commands
  #tier
  #canReopen = false
  #status = 'opening'
  #revision = 0
  #log = []
  #terminals = new Map()
  #preview
  #transcript
  #agyCalls
  #grokMetrics
  #grokReading = 0
  #agyHome
  #observedTasks
  #running
  #opening
  #error
  #configOptions = []
  #requestedApproval
  #configRevision = 0
  #configQueue = Promise.resolve()
  #receipts = new Map()
  #scheduledResults = new Map()
  #pendingPrompts = new Map()
  #permissions = new PendingInteractions(settled => {
    this.#running?.agy?.permission(this.#permissions.size > 0)
    this.#publish()
    if (settled) this.#onTurnEnded()
  })
  #listeners = new Set()
  #onTurnEnded
  #onDirectoryChange
  #scheduledRunning

  constructor(info, onTurnEnded, onDirectoryChange) {
    this.info = acpSessionInfo(info)
    // 父级只接受 Host 核对过的目录关系，不采纳 ACP 会话更新的同名字段。
    if (info.parentId) this.info.parentId = info.parentId
    this.#onTurnEnded = onTurnEnded
    this.#onDirectoryChange = onDirectoryChange
  }

  get running() {
    return this.#running !== undefined
  }

  get busy() {
    return this.running || this.#permissions.size > 0
      || Boolean(this.#native?.pending || this.#native?.queue.length || this.#native?.interactions.length)
  }

  // 外部终端的只读历史也可显示运行中。只有本连接收到的实时任务需要保留进程。
  get hasBackgroundTasks() {
    return Boolean(this.#native?.tasks.length || this.transport && liveTasks(this.capabilities, this.#log).length)
  }

  get hasQueue() { return Boolean(this.#native?.queue.length) || this.#queue.items.length > 0 }

  get revision() { return this.#revision }

  /** 只改变对外显示。写入检查、投递回执和连接回收仍使用在途轮次及原生占用。 */
  get catalogInfo() {
    return this.#scheduledRunning == null ? this.info : { ...this.info, running: this.#scheduledRunning }
  }

  /** 计划可能在原生回放替换日志后才恢复。只保留根轮次能确认的最终结论。 */
  scheduledResult(requestId) {
    if (this.#native?.pending?.requestId === requestId) return 'pending'
    return this.#scheduledResults.get(requestId)
  }

  #rememberDelivery() {
    const { entry, start } = this.#running
    if (!entry?.scheduled) return
    const [turn] = acpHistoryTurns(this.#log.slice(start))
    if (turn?.requestId !== entry.requestId) return
    if (turn.answered) this.#scheduledResults.set(entry.requestId, 'done')
    else if (turn.rejected) this.#scheduledResults.set(entry.requestId, 'rejected')
  }

  /** 仅在可重放的空闲会话退出近期缓存时使用。保留原生身份及提交摘要，防止人工重试重复投递。 */
  releaseHistory() {
    if (this.transport || this.busy || this.#opening || this.#listeners.size || this.#queue.items.length) return
    this.#log = []
    this.#terminals.clear()
    this.#preview = undefined
    this.#transcript = this.#agyCalls = undefined
    this.#grokMetrics = undefined
    this.nativeInputs?.clear()
    this.#observedTasks = undefined
    this.#scheduledRunning = undefined
    this.#configOptions = []
    this.#commands = undefined
    this.#status = 'opening'
    this.#revision++
    return true
  }

  get snapshot() {
    // Agent Host 可以确认本客户端的策略。ACP 通知和外部终端只保留请求值。
    const approval = this.#native?.approval
    const configOptions = (this.capabilities.grok || this.capabilities.agentHost) && ['idle', 'running'].includes(this.#status)
      ? [...this.#configOptions, { ...grokApproval, currentValue: approval?.value ?? this.#requestedApproval,
        confirmed: approval?.confirmed === true,
        defaultOnly: !this.capabilities.grokSessionApproval }]
      : this.#configOptions
    const agy = this.#running?.agy
    const grokMetrics = this.#native?.grokMetrics ?? this.#grokMetrics
    const agyProgress = this.#status === 'running' && (this.transport ? agy?.progress : this.#transcript?.progress)
    return {
      ...(agyProgress && { agyProgress }),
      info: this.catalogInfo, status: this.#status, revision: this.#revision, log: this.#preview ?? this.#log,
      ...(this.#preview && { historyWasPartial: true }),
      ...(this.#agyCalls && { agyCalls: this.#agyCalls }),
      ...(this.#transcript?.forkedFromId && { forkedFromId: this.#transcript.forkedFromId }),
      ...(this.#native?.forkedFromId && { forkedFromId: this.#native.forkedFromId }),
      ...(grokMetrics && { grokMetrics }),
      ...(this.#transcript?.toolLabels && { agyToolLabels: this.#transcript.toolLabels }),
      capabilities: this.capabilities, commands: this.#commands ?? this.capabilities.commands ?? [],
      acpManagement: this.#native ? { attached: true, tasks: this.#native.tasks,
        ...(this.capabilities.agentHost && { agentHost: true }), ...(this.capabilities.opencode && { opencode: true }) }
        : acpManagement(this.capabilities, this.#log, Boolean(this.transport), agy?.tasks ?? this.#observedTasks),
      tier: this.#tier,
      queue: this.#native?.queue ?? this.#queue.items, queuePaused: this.#native ? !!this.#native.queuePaused : this.#queue.paused,
      permissions: this.#native?.interactions.map(item => item.view) ?? this.#permissions.views,
      configOptions, acceptedRequestIds: Array.from(this.#receipts.keys()),
      ...(this.#error && { error: this.#error }),
    }
  }

  subscribe(notify) {
    this.#listeners.add(notify)
    return () => this.#listeners.delete(notify)
  }

  #publish(anchor) {
    // agy 的 not_fully_idle 在整个计划期间可能不变。只在显示状态切换时通知目录，
    // 最后一个定时器撤下后仍跟随模型收尾，直至原轮次结束。
    if (this.capabilities.antigravity) {
      const agy = this.#running?.agy
      const tasks = this.transport ? agy?.tasks : this.#observedTasks
      let running
      if (this.#status === 'running' && (this.#scheduledRunning != null || tasks?.some(task => task.scheduled))) {
        const progress = this.transport ? agy?.progress : this.#transcript?.progress
        running = progress?.kind !== 'scheduled'
      }
      if (running !== this.#scheduledRunning) {
        this.#scheduledRunning = running
        this.#onDirectoryChange?.()
      }
    }
    this.#revision++
    for (const listener of this.#listeners) listener(anchor)
  }

  #setInfo({ title = this.info.title, updatedAt, archived, running, model, worktree, unread, readThrough, idle, pinned, blank }) {
    const incomingTime = Date.parse(updatedAt)
    // 原生目录可能晚于会话流写入，仅采纳至少同样新的时间。
    if (Number.isNaN(incomingTime) || incomingTime < Date.parse(this.info.updatedAt)) updatedAt = this.info.updatedAt
    const info = acpSessionInfo({ ...this.info, title, updatedAt, archived: archived ?? this.info.archived,
      // 首发回显或接收回执可能早于目录更新，迟到的空快照不能把会话改回草稿。
      blank: this.info.blank === false ? false : blank ?? this.info.blank,
      unread: unread ?? this.info.unread, readThrough: readThrough ?? this.info.readThrough, idle: idle ?? this.info.idle, pinned: pinned ?? this.info.pinned,
      running: running ?? this.info.running, model: model ?? this.info.model, worktree: worktree ?? this.info.worktree })
    if (this.info.parentId) info.parentId = this.info.parentId
    if (Object.keys({ ...info, ...this.info }).every(key => info[key] === this.info[key])) return false
    this.info = info
    return true
  }

  updateInfo(info) {
    // agy 的目录摘要可能落后于本连接正在处理的轮次。
    if ((this.capabilities.antigravity && this.transport) || this.#native) info = { ...info, running: this.running }
    if (this.#setInfo(info)) this.#publish()
  }

  #recordActivity(time) {
    this.#setInfo({ updatedAt: new Date(time).toISOString() })
  }

  #appendTurnActivity(entry) {
    const time = Date.now()
    this.#recordActivity(time)
    this.#log.push({ ...entry, time })
  }

  useNewSession(transport, response, capabilities, approval) {
    this.transport = transport
    this.#requestedApproval = approval
    this.created = true
    this.info = { ...this.info, blank: true }
    this.#recordActivity(Date.now())
    this.#ready(response, capabilities)
  }

  // 正常关闭和连接异常都要撤销连接提供的操作，历史和提交回执由会话继续持有。
  #releaseTransport() {
    this.#native?.close()
    this.#native = undefined
    this.transport = this.#agyHome = undefined
    this.#requestedApproval = undefined
    this.#commands = undefined
    this.#configOptions = []
    this.#configRevision++
  }

  /** 对端确认关闭后回到可只读重放状态。保留最近历史及提交回执，避免重连重复投递。 */
  detach(transport, archived = false) {
    if (this.transport !== transport) return
    if (archived) {
      this.#queue.paused = true
      this.cancelPermissions(false)
    }
    this.#releaseTransport()
    this.#status = archived ? 'idle' : 'opening'
    this.#publish()
  }

  /** 外部轮次只更新展示状态，不占用本连接的提交队列、审批或取消句柄。 */
  applyHistory(transport, log, info, status = 'idle', tasks, transcript) {
    if (transport.signal.aborted || (this.transport && this.transport !== transport)) return
    // 原生流补读时，日志和执行状态是同一个快照。纯历史读取不能覆盖本连接已接手的轮次。
    if (this.#native && info?.running != null) {
      const start = log.findLastIndex(entry => entry.kind === 'prompt')
      this.#running = info.running ? { cancelling: false, start, entry: log[start] } : undefined
      status = info.running ? 'running' : 'idle'
    } else if (this.running) return
    if (log !== this.#log) {
      // Grok 回退和原生改写共用完整历史。只清理曾回显且已有去重回执的输入，
      // 队列、接收结果未知的提交和仍在等待回显的附件都不能靠缺失记录判定为撤销。
      if (this.#native && this.nativeInputs.size) {
        const keep = new Set(this.#native.queue.map(item => item.requestId))
        keep.add(this.#native.pending?.requestId)
        for (const entry of log) if (entry.requestId) keep.add(entry.requestId)
        for (const { kind, requestId } of this.#log) {
          if ((kind === 'prompt' || kind === 'steer') && this.#receipts.has(requestId) && !keep.has(requestId)) {
            this.nativeInputs.delete(requestId)
          }
        }
      }
      const length = this.#log.length
      const from = length && log[length - 1] === this.#log[length - 1] ? length : 0
      compactTerminalOutputs(log, this.#terminals, from)
    }
    this.#log = log
    this.#preview = undefined
    this.#readGrokTimings(transport)
    this.#grokMetrics = undefined
    this.#transcript = transcript
    this.#agyCalls = antigravityActivity(transcript, log).calls
    this.#observedTasks = tasks
    this.#setInfo(info ?? {})
    this.#status = status
    this.#canReopen = true
    this.#error = undefined
    this.#publish()
  }

  // 补充计时不阻塞会话操作。回放替换或后续轮次已结算时，旧读取结果自然失效。
  #readGrokTimings(transport) {
    if (!this.capabilities.grok || !transport?.grokTimings) return
    const log = this.#log
    const reading = ++this.#grokReading
    void transport.grokTimings(this.info, this.#grokMetrics).then(metrics => {
      if (!metrics || metrics === this.#grokMetrics || transport.signal.aborted || this.#log !== log || this.#grokReading !== reading) return
      this.#grokMetrics = metrics
      this.#publish()
    }).catch(() => {})
  }

  /** 在线落盘补充计量和运行证据。只有 ACP 拥有聊天、投递和交互句柄。 */
  observeAntigravity(home, transcript) {
    this.#agyHome = home
    const agy = this.#running?.agy
    if (this.#transcript === transcript) {
      if (agy?.checkDiagnostics()) this.#publish()
      return
    }
    this.#transcript = transcript
    const activity = antigravityActivity(transcript, this.#log)
    if (!activity.calls && !this.#agyCalls && !agy) return
    this.#agyCalls = activity.calls
    agy?.observe(transcript, activity)
    this.#publish()
  }

  #ready(response, capabilities, configRevision = this.#configRevision) {
    this.#preview = undefined
    this.capabilities = capabilities
    this.#commands = response?.availableCommands ? acpCommands(response.availableCommands) : this.#commands ?? capabilities.commands
    this.#tier = response?._meta?.antigravity?.tier?.name
    if (response?.configOptions || configRevision === this.#configRevision) {
      this.#configOptions = sessionOptions(response, capabilities)
      this.#configRevision++
    }
    this.#status = 'idle'
    this.#canReopen = canResumeSession(capabilities)
    this.#error = undefined
    this.#publish()
  }

  /** 并发打开共享同一次 load 或 resume。只在成功完成回放后替换当前历史。 */
  open(transport) {
    if (this.#opening?.transport === transport) return this.#opening.promise
    if (this.transport === transport && this.#status !== 'unavailable') return
    this.#observedTasks = undefined
    this.transport = transport
    this.#status = 'opening'
    this.#error = undefined
    const opening = { transport }
    opening.promise = this.#attach(opening).finally(() => {
      if (this.#opening === opening) this.#opening = undefined
    })
    this.#opening = opening
    this.#publish()
    return opening.promise
  }

  async #attach(opening) {
    const { transport } = opening
    const configRevision = this.#configRevision
    try {
      const capabilities = await transport.ready
      transport.signal.throwIfAborted()
      const { sessionId, cwd } = this.info
      this.capabilities = capabilities
      if (transport.attach) {
        this.nativeInputs ??= new Map()
        const response = await transport.attach(this)
        if (transport.signal.aborted || this.transport !== transport) {
          response.live.close()
          throw new AcpHostError('原生会话连接已变更。', 409)
        }
        this.#log = response.log
        this.#terminals.clear()
        this.#native = response.live
        this.info = { ...this.info, blank: response.log.length ? false : this.info.blank }
        this.#ready(response, capabilities)
        response.live.start()
        return
      }
      const { additionalDirectories } = this.info
      const input = { sessionId, cwd, mcpServers: transport.mcpServers?.(capabilities) ?? [], ...(additionalDirectories && { additionalDirectories }),
        ...(capabilities.grok && { _meta: { askUserQuestion: true } }) }
      let response
      if (capabilities.v2 || capabilities.loadSession) {
        opening.replay = []
        opening.terminals = new Map()
        response = capabilities.v2
          ? await transport.agent.request(methods.agent.session.resume, { ...input, replayFrom: { type: 'start' } })
          : await transport.agent.request(methods.agent.session.load, input)
        transport.signal.throwIfAborted()
        if (capabilities.antigravity) {
          const matched = restoreAntigravityArtifacts(transport.antigravityHome, sessionId, this.#log, opening.replay)
          // agy 可能从进程缓存重放终端接手前的历史。不能用落后的会话替换只读快照或继续投递。
          if (this.#log.length && this.#log.every(entry => entry.replay)
            && (!matched || acpHistoryTurns(opening.replay).length < acpHistoryTurns(this.#log).length)) {
            throw new AcpHostError('Antigravity 重放的会话缺少最近的输入，请重新连接 Agent 后再发送。', 409)
          }
          restoreAntigravityAnswers(this.#log, opening.replay)
          restoreAntigravityFailures(this.#log, opening.replay)
        }
        this.#log = opening.replay
        this.#terminals = opening.terminals
        this.#readGrokTimings(transport)
        this.#grokMetrics = undefined
        this.#agyCalls = antigravityActivity(this.#transcript, this.#log).calls
        opening.replay = undefined
      } else if (capabilities.sessionCapabilities?.resume != null) {
        response = await transport.agent.request(methods.agent.session.resume, input)
        transport.signal.throwIfAborted()
      } else {
        this.#canReopen = false
        throw new AcpHostError('此 ACP Agent 无法从新连接打开已有会话。', 409)
      }
      this.#ready(response, capabilities, configRevision)
    } catch (error) {
      const failure = publicAcpError(error)
      if (this.transport === transport) this.#unavailable(failure.message)
      throw failure
    }
  }

  // 配置只在实际开始时取值。终端持有的 Grok 会话可能在另一端切换模型和权限，
  // 不能用本客户端的默认值补齐。ACP 的审批通知也没有生效回执。
  #turnEnvironment(entry) {
    const { grok, antigravity } = this.capabilities
    if (!(this.#native || grok || antigravity)) return
    if (this.#native && !this.nativeInputs.has(entry.requestId)) return entry.environment
    const value = category => {
      const item = this.#configOptions.find(option => option.category === category)
      if (typeof item?.currentValue === 'string') return item.currentValue
    }
    const model = value('model')
    const effort = value('thought_level')
    const mode = value('mode')
    const approval = this.#native?.approval
    const trigger = entry.queued ? 'queue' : !this.#native && (entry.scheduled ? 'schedule' : 'user')
    return {
      ...(trigger && { trigger }),
      ...(model && { model }), ...(effort && { effort }),
      ...(mode && (antigravity ? { permissionMode: mode } : { workMode: mode })),
      ...(approval?.confirmed && { approvalPolicy: approval.value }),
      ...entry.environment,
    }
  }

  // 原生流已经包含两端输入。只在回显时建立轮次，不在网页提交时再插一行。
  nativeEntry(entry) {
    if (entry.kind === 'prompt') {
      entry.environment = this.#turnEnvironment(entry)
      this.info = { ...this.info, blank: false }
      if (this.#running) {
        this.#running.entry = entry
        this.#running.start = this.#log.length
      }
    }
    this.#log.push(entry)
    this.#recordActivity(entry.time)
    this.#publish()
  }

  nativeAnchor(head) {
    const index = this.#log.findLastIndex(item => item.kind === 'prompt')
    if (index < 0 || this.#log[index].requestId !== head.requestId) return
    const { requestId, before, nativeTurn } = head
    const entry = this.#log[index]
    if (entry.before === before && entry.nativeTurn === nativeTurn) return
    // 只修订最后一条根输入的位置，正文不变。各订阅独立判断是否已经发过该输入。
    this.#log = this.#log.with(index, { ...entry, before, nativeTurn })
    this.#publish({ index, requestId, before, nativeTurn })
  }

  nativePreview(log) {
    // 最近一页只供预览。后续分页失败时保留不完整标记，不能按已加载的全文导出。
    this.#preview = log
    this.#publish()
  }

  nativeChanged() {
    this.#publish()
    this.#onTurnEnded()
  }

  get nativeSession() { return this.#native }

  applyOptions(transport, response) {
    if (transport.signal.aborted || (this.transport && (this.transport !== transport || !this.#native))) return
    this.#configOptions = sessionOptions(response, this.capabilities)
    this.#configRevision++
    if (response.availableCommands) this.#commands = acpCommands(response.availableCommands)
    this.#publish()
  }

  modelsChanged(models) {
    if (!models?.availableModels) return
    const updated = grokSessionModels(models, this.#configOptions)
    this.capabilities = { ...this.capabilities, models: updated }
    this.#configOptions = this.#configOptions.filter(option => !['model', 'thought_level'].includes(option.category)).concat(updated)
    this.#configRevision++
    this.#publish()
  }

  // 单独的模型变更通知没有新目录。不能把上一个模型的档位继续展示或写给新模型。
  #clearPreviousEffort(model) {
    if (this.capabilities.grok && model != null
      && this.#configOptions.some(item => item.category === 'model' && item.currentValue !== model)) {
      this.#configOptions = this.#configOptions.filter(item => item.category !== 'thought_level')
    }
  }

  update(update) {
    const type = update.sessionUpdate
    const root = !update.childSessionId
    const infoChanged = root && (type === 'session_info_update' && this.#setInfo(update)
      || type === 'session_summary_generated' && this.#setInfo({ title: update.session_summary }))
    if (root && type === 'available_commands_update') this.#commands = acpCommands(update.availableCommands)
    if (root && type === 'config_option_update') {
      this.#configOptions = sessionOptions(update, this.capabilities, this.#configOptions)
      this.#configRevision++
    }
    if (root && (type === 'current_mode_update' || type === 'model_changed')) {
      const values = { mode: update.currentModeId, model: update.model_id, thought_level: update.reasoning_effort }
      this.#clearPreviousEffort(values.model)
      this.#configOptions = this.#configOptions.map(item => values[item.category] == null ? item
        : { ...item, currentValue: values[item.category] })
    }
    if (root && type === 'queue_changed' && this.capabilities.grok) this.#queue.observe(update.entries ?? [])
    const historical = this.#opening?.replay
    const replay = historical !== undefined
    const entries = historical ?? this.#log
    const time = Date.now()
    if (!replay && (this.#running || ['agent_message_chunk', 'user_message_chunk', 'tool_call'].includes(type))) this.#recordActivity(time)
    if (root && this.capabilities.antigravity && type === 'agent_message_chunk' && update.content?.type === 'text') {
      const diagnostic = antigravityDiagnostic(update.content.text)
      if (diagnostic) {
        if (replay && diagnostic.kind === 'failure') {
          entries.push({ kind: 'update', replay, time,
            update: { sessionUpdate: 'turn_completed', ...antigravityError(diagnostic.reason) } })
        } else if (!replay) {
          this.#running?.agy?.diagnostic(diagnostic)
          this.#publish()
        }
        return
      }
    }
    const entry = { kind: 'update', time, replay, update }
    if (root && this.capabilities.antigravity && type === 'tool_call' && update.name === 'ask_question') {
      entry.questions = antigravityQuestions(update.rawInput)
    }
    entries.push(entry)
    if (type === 'terminal_update' || type === 'terminal_output_chunk') {
      compactTerminalOutputs(entries, replay ? this.#opening.terminals : this.#terminals, entries.length - 1)
    }
    if (!replay && root) this.#running?.agy?.update(update)
    if (!replay && root && acpAnswerUpdate(type)) this.#confirmPrompt(this.#running)
    if (!replay && root && type === 'state_update' && !this.#running?.agy) {
      if (update.state === 'idle' && this.#running) {
        const { stopReason, interruptReason } = update
        return this.#finish(this.#running, { stopReason, ...(this.#native && interruptReason && { interruptReason }),
          ...(this.#native && update.error && { error: update.error }) })
      }
      if (['running', 'requires_action'].includes(update.state) && !this.#running) {
        this.#running = { cancelling: false }
        this.#status = 'running'
        if (this.#native) this.info = { ...this.info, running: true }
      }
    }
    if (!replay || infoChanged) this.#publish()
  }

  #unavailable(message) {
    this.#releaseTransport()
    this.#queue.paused = true
    this.#queue.native = []
    this.#status = 'unavailable'
    this.#error = message
    if (this.#running) {
      this.#rememberDelivery()
      if (this.#running.agy) this.info = { ...this.info, running: false }
      this.#running.agy?.dispose()
      this.#running = undefined
      this.#appendTurnActivity({ kind: 'done', error: 'ACP 连接已断开，无法确认上次提交是否完成。' })
    }
    this.cancelPermissions(false)
    this.#publish()
  }

  disconnect(error, retired = false) {
    const failure = publicAcpError(error)
    if (retired || (this.#canReopen && failure.status !== 403)) this.recoveryGeneration++
    const withoutResume = !this.#canReopen && (this.#status === 'idle' || this.#status === 'running')
    this.#unavailable(withoutResume && !retired ? '此 ACP Agent 无法从新连接打开已有会话。' : failure.message)
  }

  receipt(requestId, content) {
    const recorded = this.#receipts.get(requestId)
    if (recorded === undefined) return false
    if (recorded !== contentDigest(content)) throw new AcpHostError('ACP 提交 ID 已经用于不同的内容。', 409)
    return true
  }

  // 原生侧可能已有输入而本 Host 没有回执。编辑重发须在旧历史仍完整时也做同一检查。
  checkNativeInput(requestId) {
    if (this.#native && (this.nativeInputs.has(requestId) || this.#native.queue.some(item => item.requestId === requestId)
      || this.#log.some(item => item.requestId === requestId))) {
      throw new AcpHostError('Agent 已收到或可能已收到此消息，请核对会话。', 409)
    }
  }

  /** 用浏览器原始提交做去重。上传收据和引用解析后的正文可以随历史变化。 */
  async prompt(requestId, content, mode = 'queue', submitted = content) {
    if (this.receipt(requestId, submitted)) return
    // 原提交仍在等待 Agent 确认时，即使人工重试切换了发送方式，也只能等待同一回执。
    const digest = contentDigest(submitted)
    const pending = this.#pendingPrompts.get(requestId)
    if (pending) {
      if (pending.digest !== digest) throw new AcpHostError('ACP 提交 ID 已经用于不同的内容。', 409)
      return pending.promise
    }
    if (this.#queue.waiting.some(item => item.requestId === requestId)) {
      throw new AcpHostError('此条输入已暂停，请在队列中核对。', 409)
    }
    if (!['idle', 'running'].includes(this.#status)) throw new AcpHostError('当前 ACP 会话尚未就绪。', 409)
    this.transport.signal.throwIfAborted()
    const entry = { requestId, content, ...(mode === 'scheduled' && { scheduled: true }) }
    const native = this.#native
    if (native || mode === 'steer') {
      this.checkNativeInput(requestId)
      const { blank } = this.info
      const promise = native ? native.send(entry, mode === 'steer') : this.steer(entry)
      this.#pendingPrompts.set(requestId, { digest, promise })
      try { await promise } finally { this.#pendingPrompts.delete(requestId) }
      if (native) {
        this.info = { ...this.info, blank: false }
        this.#confirmPrompt({ entry, blank })
      }
    } else if (this.running || this.#queue.waiting.length) {
      this.#queue.waiting.push({ ...entry, queued: true })
    } else this.#start(entry)
    this.#receipts.set(requestId, digest)
    this.#publish()
  }

  // 服务接收队列的回执早于 Agent 接收。首条真实投递随会话摘要返回，跨页面也能核对。
  #confirmPrompt(running) {
    const entry = running?.entry
    if (!entry || entry.scheduled || entry.goal || this.info.firstPromptId || (!this.created && !running.blank)) return false
    if (this.#native && !this.nativeInputs.has(entry.requestId)) return false
    this.info = { ...this.info, firstPromptId: entry.requestId }
    return true
  }

  #start(entry) {
    this.info = { ...this.info, blank: false }
    this.#error = undefined
    if (entry.rejected) {
      this.#receipts.set(entry.requestId, contentDigest(entry.content))
      const { rejected, ...retry } = entry
      entry = retry
    }
    this.#appendTurnActivity({ kind: 'prompt', ...entry, environment: this.#turnEnvironment(entry) })
    this.#queue.paused = false
    const running = { cancelling: false, entry, start: this.#log.length - 1 }
    this.#running = running
    this.#status = 'running'
    if (this.capabilities.antigravity && !this.capabilities.v2) {
      this.info = { ...this.info, running: true }
      running.agy = new AntigravityTurn(this.info.sessionId, this.#agyHome, this.#log,
        () => this.#publish(), result => this.#finish(running, result))
      running.agy.send(entry.content)
    }
    void sendAcpPrompt(this, entry, false).then(
      result => {
        if (result && running.agy) running.agy.reply(result)
        else if (result) this.#finish(running, result)
        else if (this.#confirmPrompt(running)) this.#publish()
      },
      error => running.agy ? running.agy.reply(turnFailure(error)) : this.#finish(running, turnFailure(error)),
    )
  }

  #finish(running, result) {
    if (this.#running !== running) return
    running.agy?.dispose()
    if (!this.#native && !result.rejected && (!result.error || running.agy && result.errorCode)) this.#confirmPrompt(running)
    if (this.#native || running.agy) this.info = { ...this.info, running: false }
    this.#appendTurnActivity({ kind: 'done', ...result })
    if (this.#transcript) this.#agyCalls = antigravityActivity(this.#transcript, this.#log).calls
    this.#rememberDelivery()
    this.#running = undefined
    this.#status = 'idle'
    this.#permissions.cancel(result.rejected ? undefined : running)
    if (result.rejected) {
      // Claude 的写入者保护会撤销已加载的会话，下一次查看重新走只读历史。
      const { entry } = running
      if (entry) {
        this.#receipts.delete(entry.requestId)
        // 已从编辑器交接的输入保留在暂停队列，等待用户处理，不会因重放而消失。
        if (!entry.scheduled) this.#queue.waiting.unshift({ ...entry, rejected: true })
      }
      this.transport = this.#agyHome = undefined
      this.#error = result.error
    }
    if (result.error || result.stopReason === 'cancelled') this.#queue.paused = true
    this.#readGrokTimings(this.transport)
    if (!this.#queue.paused && this.#queue.waiting.length) this.#start(this.#queue.waiting.shift())
    this.#publish()
    this.#onTurnEnded()
  }

  async steer(entry) {
    const running = this.#running
    if (!running || running.cancelling) throw new AcpHostError('当前轮次无法接收插话。', 409)
    const transport = this.transport
    const previous = this.#log.at(-1)
    const time = Date.now()
    // agy 允许原请求在插话抵达时先返回，也可能先回复插话。两者都属于原轮次。
    running.agy?.send(entry.content)
    const sending = sendAcpPrompt(this, entry, true)
    if (running.agy) {
      void sending.then(result => running.agy.reply(result), error => running.agy.reply(turnFailure(error)))
    } else await sending
    transport.signal.throwIfAborted()
    if (running === this.#running) this.#appendTurnActivity({ kind: 'steer', ...entry })
    else {
      // 成功回执可能晚于下一轮。按发起时的条目定位，已被重放替换的历史以原生内容为准。
      const index = this.#log.lastIndexOf(previous)
      if (index < 0) return
      let position = index + 1
      while (this.#log[position]?.kind === 'steer') position++
      this.#log = this.#log.toSpliced(position, 0, { kind: 'steer', ...entry, time })
      if (this.#running?.start >= position) this.#running.start++
      // 日志替换使原轮结算时尚未完成的计时读取失效。
      this.#readGrokTimings(transport)
    }
    this.#publish()
  }

  /** Claude 的空闲目标请求会占用完整的 prompt 周期，需像普通提交一样允许停止和审批。 */
  async changeGoal(action, objective) {
    const sessionId = this.info.sessionId
    const operation = { sessionId, action, ...(objective && { objective }) }
    if (this.running) return this.transport.agent.request('_session/goal', operation)
    if (this.#queue.waiting.length) throw new AcpHostError('请先处理尚未发送的消息。', 409)
    this.#start({ requestId: randomUUID(), content: [{ type: 'text', text: '/goal ' + (objective ?? 'clear') }], goal: operation })
    this.#publish()
  }

  /** 来源退出时保留当前轮次的审批，禁止旧进程自动领取下一条输入。 */
  pauseQueue() {
    if (this.#queue.paused || (!this.running && !this.#queue.waiting.length)) return
    this.#queue.paused = true
    this.#publish()
  }

  async changeQueue(id, action, prepare) {
    if (this.#native) return this.#native.changeQueue(id, action)
    try {
      if (action?.kind === 'resume') this.#queue.paused = false
      else await this.#queue.change(this, id, action, prepare)
      if (!this.running && !this.#queue.paused && this.#queue.waiting.length) this.#start(this.#queue.waiting.shift())
    } finally {
      // 等插话回执时原轮可能已经发布空队列。失败恢复的原稿和暂停状态也要交付。
      this.#publish()
    }
  }

  requestPermission(method, params, signal) {
    if (this.#running?.cancelling) return cancelledInteraction(method)
    const root = params.sessionId === this.info.sessionId
    return this.#permissions.request(method, params, signal, root ? this.#running : undefined,
      root && this.capabilities.antigravity ? this.#log : undefined)
  }

  settlePermission(requestId, optionId, answer) {
    if (this.#native) {
      const item = this.#native.interactions.find(item => item.view.requestId === requestId)
      if (!item) throw new AcpHostError('原生交互已结束。', 409)
      return item.answer(optionId, answer)
    }
    this.#permissions.answer(requestId, optionId, answer)
  }

  completeElicitation(id) {
    this.#permissions.completeElicitation(id)
  }

  cancelPermissions(publish = true) {
    if (this.#permissions.cancel() && publish) this.#publish()
  }

  async cancel() {
    if (this.#native) return this.#native.cancel()
    const running = this.#running
    if (!this.transport && this.#status === 'running') throw new AcpHostError('此轮正在终端运行，请在终端停止。', 409)
    if ((!running && !this.#permissions.size) || running?.cancelling) return
    this.#queue.paused = true
    const transport = this.transport
    if (running) running.cancelling = true
    try {
      await transport.agent.notify(methods.agent.session.cancel, { sessionId: this.info.sessionId })
      if (this.#running === running) {
        running?.agy?.cancel()
        if (this.#running === running) this.cancelPermissions()
      }
    } catch (error) {
      if (running) running.cancelling = false
      throw error
    }
  }

  /** 先选模型再读取其余可用值。新会话已创建时不能因旧偏好失效而重复创建。 */
  async applyDefaults(defaults) {
    for (const category of ['model', 'thought_level', 'mode', 'permission']) {
      const option = this.#configOptions.find(item => item.category === category && item.type === 'select')
      if (!option || !Object.hasOwn(defaults, option.id)) continue
      const value = defaults[option.id]
      if (value === option.currentValue) continue
      try {
        if (!optionChoices(option).some(item => item.value === value)) {
          throw new AcpHostError('此会话没有对应的默认选项。', 409)
        }
        await this.configure(option.id, value)
      } catch (error) {
        this.#error = '新会话默认值未全部应用。' + publicAcpError(error).message
        this.#publish()
        break
      }
    }
  }

  configure(configId, value) {
    const transport = this.transport
    const operation = this.#configQueue.then(() => this.#configure(transport, configId, value))
    this.#configQueue = operation.catch(() => {})
    return operation
  }

  async #configure(transport, configId, value) {
    if (!transport || this.transport !== transport) throw new AcpHostError('ACP Agent 连接已断开。', 503)
    if (this.#native) {
      const response = await this.#native.configure(configId, value)
      if (this.transport !== transport) return
      this.#configOptions = response.configOptions
      this.#publish()
      return
    }
    if (this.capabilities.grok && configId === grokApproval.id) {
      await requestGrokApproval(transport, this.info.sessionId, value)
      if (this.transport === transport) {
        this.#requestedApproval = value
        this.#publish()
      }
      return
    }
    const option = this.#configOptions.find(option => option.id === configId)
    if (!option) throw new AcpHostError('Agent 未提供此配置项。', 400)
    const revision = this.#configRevision
    const response = await setSessionOption(transport, this.info.sessionId, this.capabilities, option, value)
    if (this.transport === transport && this.#configRevision === revision) {
      if (!response?.configOptions && option.category === 'model') this.#clearPreviousEffort(value)
      this.#configOptions = response?.configOptions ? sessionOptions(response, this.capabilities, this.#configOptions)
        : this.#configOptions.map(item => item === option ? { ...item, currentValue: value } : item)
      this.#configRevision++
      this.#publish()
    }
  }
}
