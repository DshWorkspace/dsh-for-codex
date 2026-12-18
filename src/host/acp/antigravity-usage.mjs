import { acpHistoryTurns } from '../../shared/acp-history.js'

function inputText(blocks) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('').trim()
}

// ACP 续聊会重新分配工具 ID，文字也可能分片。仅在输入已核对的同一轮内按顺序关联。
function outputs(log, from, end) {
  const answers = []
  const tools = []
  let answer
  for (let position = from; position < end; position++) {
    const update = log[position].update
    if (!update || update.childSessionId) continue
    const { sessionUpdate: kind, messageId, content } = update
    if (kind === 'tool_call') {
      tools.push(update)
      answer = undefined
    } else if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      if (!answer || answer.messageId !== messageId) {
        answer = { position, messageId, text: '' }
        answers.push(answer)
      }
      if (kind === 'agent_message') answer.text = inputText(content)
      else if (content?.type === 'text') answer.text += content.text
    }
  }
  return { answers, tools }
}

/** 终端历史与在线会话只交换调用计数、用量和关联键，绝不把日志中的原文带入在线流。 */
export function antigravityUsage(history, log) {
  if (!history?.measurements?.size) return
  const turns = acpHistoryTurns(log)
  const inputs = new Map()
  const native = history.log === log
  const source = native ? turns : acpHistoryTurns(history.log)
  let cursor = 0
  for (const turn of turns) {
    const end = turns[turn.index + 1]?.start ?? log.length
    const match = content => {
      const input = source[cursor++]
      if (!input || !native && inputText(input.content) !== inputText(content)) return
      inputs.set(input.userId, turn.index)
    }
    match(turn.content)
    if (!native) for (let i = turn.start; i < end; i++) if (log[i].kind === 'steer') match(log[i].content)
  }

  const byTurn = {}
  let model, current, answer, tool
  for (const row of history.measurements.values()) {
    const index = inputs.get(row.input)
    if (index === undefined) continue
    if (current !== index) {
      current = index
      model = outputs(log, turns[index].start, turns[index + 1]?.start ?? log.length)
      answer = tool = 0
    }
    const call = { step: row.step, time: row.time, usage: row.usage }
    if (row.compaction) call.compaction = true
    if (typeof row.answer === 'string' && row.answer) {
      const candidate = model.answers[answer++]
      if (candidate?.text.trim() === row.answer.trim()) call.messagePosition = candidate.position
    }
    if (row.tools?.length) {
      const group = model.tools.slice(tool, tool + row.tools.length)
      tool += row.tools.length
      if (group.length === row.tools.length && group.every((item, i) =>
        native ? item.toolCallId === row.tools[i].toolCallId : (item.name ?? item.title) === row.tools[i].title)) {
        call.tools = group.map(item => item.toolCallId)
      }
    }
    const calls = byTurn[index + 1] ??= []
    calls.push(call)
  }
  return byTurn
}
