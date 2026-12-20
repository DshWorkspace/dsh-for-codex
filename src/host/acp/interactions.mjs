import { randomUUID } from 'node:crypto'
import { antigravityInteraction } from './antigravity-questions.mjs'
import { mcpElicitationResponse, projectMcpElicitation } from '../mcp-elicitation.mjs'
import { AcpHostError } from './errors.mjs'

const denied = { outcome: 'cancelled' }

export function cancelledInteraction(method) {
  if (method === 'session/request_permission') return { outcome: denied }
  if (method === 'elicitation/create') return { action: 'cancel' }
  return denied
}

// Grok ACP 按原文收答案，Agent Host 按 ID 收答案。表单字段均按位置编号，允许题面重复。
export function questionForm({ questions, mode }, useOptionIds = false) {
  const properties = {}
  questions.forEach(({ question, options = [], multiSelect, multi_select }, index) => {
    const choices = options.map(({ label, id, description }) => ({ const: useOptionIds ? id : label, title: label, description }))
    if (choices.length) properties['q' + index] = multiSelect || multi_select
      ? { title: question, type: 'array', items: { anyOf: choices } }
      : { title: question, type: 'string', oneOf: choices }
    properties['note' + index] = { type: 'string', title: choices.length ? '补充回答' : question }
  })
  if (mode === 'plan') properties.decision = { type: 'string', title: '计划', default: 'accepted',
    enum: ['accepted', 'chat_about_this', 'skip_interview'], enumNames: ['提交回答', '继续讨论', '跳过问题并制定计划'] }
  return { mode: 'form', requestedSchema: { type: 'object', properties } }
}

function questionAnswer({ questions }, fields) {
  const answers = []
  const notes = []
  questions.forEach(({ question }, index) => {
    const selection = fields['q' + index]
    const note = fields['note' + index]?.trim()
    const values = Array.isArray(selection) ? selection : selection ? [selection] : []
    if (values.length || note) answers.push([question, values.length ? values : ['Other']])
    if (note) notes.push([question, { notes: note }])
  })
  if (fields.decision && fields.decision !== 'accepted') return {
    outcome: fields.decision, partial_answers: Object.fromEntries(answers.map(([key, values]) => [key, values.join(', ')])),
  }
  return { outcome: 'accepted', answers: Object.fromEntries(answers), ...(notes.length && { annotations: Object.fromEntries(notes) }) }
}

/** 同一份待处理请求既约束网页可选值，也决定 ACP 应答格式。关闭面板不会选择批准。 */
export function acpInteraction(method, params) {
  const { subject, options, _meta } = params
  if (method === 'session/request_permission') {
    const toolCall = subject ? subject.type === 'tool_call' && subject.toolCall : params.toolCall
    if (!toolCall || !Array.isArray(options)) return
    const permission = _meta?.jetbrains?.air?.permission ?? { title: params.title, description: params.description }
    const review = _meta?.antigravity?.autoReview ?? toolCall?._meta?.antigravity?.autoReview
    return {
      view: { toolCall, options, permission, review },
      answer(optionId) {
        if (optionId == null) return cancelledInteraction(method)
        if (!options.some(option => option.optionId === optionId)) throw new AcpHostError('请选择 Agent 提供的审批选项。', 400)
        return { outcome: { outcome: 'selected', optionId } }
      },
    }
  }
  const plan = method === '_x.ai/exit_plan_mode'
  const questions = method === '_x.ai/ask_user_question'
  const form = plan ? { mode: 'form', message: params.planContent, requestedSchema: {
    type: 'object', required: ['decision'], properties: {
      decision: { title: '计划审批', type: 'string', enum: ['approved', 'cancelled', 'abandoned'], enumNames: ['批准执行', '退回修改', '放弃计划'] },
      feedback: { title: '修改意见', type: 'string' },
    },
  } } : questions ? questionForm(params) : params
  const request = projectMcpElicitation({ ...form, mode: form.mode ?? 'form',
    serverName: form.serverName ?? _meta?.serverName ?? (plan || questions ? 'Grok' : 'Agent') })
  if (request.error) request.error = '当前请求需要在 Agent 原生客户端处理。'
  return {
    view: { form: request },
    answer(_, submitted) {
      if (!submitted) return cancelledInteraction(method)
      const response = mcpElicitationResponse(request, submitted)
      if (!response) throw new AcpHostError('请检查表单的必填项和选项。', 400)
      if (!questions && !plan) return response
      if (response.action !== 'accept') return denied
      if (questions) return questionAnswer(params, response.content)
      const { decision, feedback } = response.content
      return { outcome: decision, ...(decision === 'cancelled' && feedback && { feedback }) }
    },
  }
}

/** 每个 ACP 会话独立持有反向请求。原生撤销、网页应答和轮次清理共用一次性结算。 */
export class PendingInteractions {
  #permissions = new Map()
  #changed

  constructor(changed) {
    this.#changed = changed
  }

  get size() { return this.#permissions.size }
  get views() { return Array.from(this.#permissions.values(), item => item.view) }

  request(method, params, signal, turn, agyLog) {
    const cancelled = cancelledInteraction(method)
    if (signal.aborted) return cancelled
    let interaction = acpInteraction(method, params)
    if (!interaction) return cancelled
    if (agyLog && method === 'elicitation/create') {
      const { toolCallId } = params
      interaction = antigravityInteraction(agyLog, toolCallId, interaction, answers => {
        agyLog.push({ kind: 'update', time: Date.now(), answers, update: { sessionUpdate: 'tool_call_update', toolCallId } })
      })
    }
    const requestId = randomUUID()
    const { promise, resolve } = Promise.withResolvers()
    const abort = () => settle(cancelled)
    const settle = (outcome, publish = true) => {
      if (!this.#permissions.delete(requestId)) return
      signal.removeEventListener('abort', abort)
      resolve(outcome)
      if (publish) this.#changed(true)
    }
    this.#permissions.set(requestId, { turn, view: { requestId, ...interaction.view }, settle, cancelled,
      answer: interaction.answer, elicitationId: params.elicitationId })
    signal.addEventListener('abort', abort, { once: true })
    this.#changed(false)
    return promise
  }

  answer(requestId, optionId, answer) {
    const pending = this.#permissions.get(requestId)
    if (!pending) throw new AcpHostError('ACP 审批已结束。', 404)
    pending.settle(pending.answer(optionId, answer))
  }

  completeElicitation(id) {
    if (id != null) for (const item of this.#permissions.values()) {
      if (item.elicitationId === id) item.settle({ action: 'accept' })
    }
  }

  // 批量清理后由会话一次发布最终状态，避免半途唤醒队列。子会话请求不属于根轮次。
  cancel(turn) {
    const before = this.size
    for (const pending of this.#permissions.values()) {
      if (!turn || pending.turn === turn) pending.settle(pending.cancelled, false)
    }
    return this.size !== before
  }
}
