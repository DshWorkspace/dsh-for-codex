import { isDeepStrictEqual } from 'node:util'
import { AcpHostError } from './transport.mjs'

/** 两种终端日志和 ACP 共用同一题号。题面可以重复，选项值由实时表单指定。 */
export function antigravityQuestions(input) {
  let questions = input?.questions
  if (typeof questions === 'string') {
    try { questions = JSON.parse(questions) } catch { return }
  }
  if (!Array.isArray(questions) || !questions.length || !questions.every(q =>
    typeof q?.question === 'string' && Array.isArray(q.options) && q.options.every(label => typeof label === 'string'))) return
  return questions.map(({ question, options, is_multi_select }, index) => ({
    id: 'q' + (index + 1), question, options: options.map(label => ({ label })), multi_select: is_multi_select === true,
  }))
}

/** agy 在回执中用逗号加空格连接多选项和补充文字。不能无歧义还原时保留整段回答。 */
export function antigravityAnswers(questions, output) {
  if (!questions || typeof output !== 'string') return
  const text = output.replace(/\r\n/g, '\n').replace(/^Created At: [^\n]+\nCompleted At: [^\n]+\n(?:Duration: [^\n]+\n)?/, '')
  const markers = [...text.matchAll(/^A(\d+):[ ]?/gm)]
  if (markers.length !== questions.length || markers[0].index !== 0
    || markers.some((match, i) => match[1] !== String(i + 1))) return
  return questions.map(({ id, options, multi_select }, index) => {
    const marker = markers[index]
    const value = text.slice(marker.index + marker[0].length, markers[index + 1]?.index).trimEnd()
    const labels = options.map(option => option.label)
    if (labels.includes(value)) return { id, selected: [value] }
    if (!value || value === 'User Skipped') return { id, selected: [] }
    if (multi_select && !labels.some(label => label.includes(', '))) {
      const parts = value.split(', ')
      if (parts.every(part => labels.includes(part))) return { id, selected: parts }
    }
    return { id, selected: [], custom: value }
  })
}

// 仅匹配当前轮次仍在等待的根会话工具，不能复用旧轮次或子会话的同名调用。
function pendingQuestions(log, toolCallId) {
  for (let i = log.length - 1; i >= 0; i--) {
    const { kind, replay, update, questions, answers } = log[i]
    if (replay || kind === 'done' || kind === 'prompt') return
    if (update?.toolCallId !== toolCallId || update.childSessionId) continue
    if (answers || ['completed', 'failed', 'cancelled'].includes(update.status)) return
    if (update.sessionUpdate === 'tool_call') return questions
  }
}

/** 普通 MCP 表单即便也使用 q1 字段，仍走原表单路径。 */
export function antigravityInteraction(log, toolCallId, interaction, record) {
  const { form } = interaction.view
  if (!toolCallId || !form?.fields) return interaction
  const questions = pendingQuestions(log, toolCallId)
  if (!questions || form.fields.length !== questions.length * 2) return interaction
  const fields = new Map(form.fields.map(field => [field.name, field]))
  for (const { id, question, multi_select, options } of questions) {
    const field = fields.get(id)
    const other = fields.get(id + '_other')
    // DSH 会预选并剥去后缀式推荐标记。agy 用前缀，遇到会被改写的标签则沿用表单。
    if (field?.title !== question || field.type !== (multi_select ? 'array' : 'string')
      || other?.type !== 'string' || other.options || field.options?.length !== options.length
      || !options.every(({ label }, i) => label === field.options[i].label)
      || options.some(({ label }) => /[（(](?:recommended|推荐)[）)]\s*$/i.test(label))
      || new Set(options.map(option => option.label)).size !== options.length) return interaction
  }

  return {
    view: { questionToolCallId: toolCallId },
    answer(_, submitted) {
      if (!submitted) return interaction.answer()
      const answers = submitted.answers
      const invalid = new AcpHostError('请检查问题的选项和回答。', 400)
      if (!Array.isArray(answers) || answers.length !== questions.length) throw invalid
      const content = {}
      const replies = questions.map(({ id, multi_select }, index) => {
        const answer = answers[index]
        if (answer?.id !== id || !Array.isArray(answer.selected)
          || (!multi_select && answer.selected.length + (answer.custom ? 1 : 0) > 1)) throw invalid
        const selected = answer.selected.map(label => {
          const option = fields.get(id).options.find(item => item.label === label)
          if (!option) throw invalid
          return option.value
        })
        if (selected.length) content[id] = multi_select ? selected : selected[0]
        if (answer.custom !== undefined) content[id + '_other'] = answer.custom
        return { id, selected: answer.selected, ...(answer.custom && { custom: answer.custom }) }
      })
      const response = interaction.answer(undefined, { action: 'accept', content })
      // ACP 的 completed 和 session/load 只有题目。保留通过原表单校验的回答，等工具成功后才展示。
      record(replies)
      return response
    },
  }
}

/** 续聊时 ACP 用 UUID 替换终端的步骤编号。只在整组调用顺序、题面与选项吻合时接回终端回答。 */
export function restoreAntigravityAnswers(previous, replay) {
  const calls = previous.filter(entry => entry.questions)
  const loaded = replay.filter(entry => entry.questions)
  if (!calls.length || loaded.length !== calls.length) return
  const answers = new Map(previous.filter(entry => entry.answers).map(entry => [entry.update.toolCallId, entry.answers]))
  if (!answers.size || !loaded.every((entry, i) => isDeepStrictEqual(entry.questions, calls[i].questions))) return
  for (const [i, entry] of loaded.entries()) {
    const { toolCallId, name } = calls[i].update
    if (name && toolCallId !== entry.update.toolCallId) continue
    if (answers.has(toolCallId)) entry.answers = answers.get(toolCallId)
  }
}
