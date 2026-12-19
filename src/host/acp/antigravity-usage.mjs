import { acpHistoryTurns } from '../../shared/acp-history.js'

export function inputText(blocks) {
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

/** 本地记录和 ACP 都按输入顺序核对，不能用最后一条同名输入替代未到达的插话。 */
function antigravityInputs(history, log, turns) {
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

  return inputs
}

/** 终端历史与在线会话只交换调用计数、用量和关联键，绝不把日志中的原文带入在线流。 */
export function antigravityActivity(history, log) {
  if (!history?.measurements) return {}
  const turns = acpHistoryTurns(log)
  const inputs = antigravityInputs(history, log, turns)
  const native = history.log === log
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
    const call = { step: row.step, time: row.time, usage: row.usage, ...row.timing }
    if (!row.compaction && typeof row.model === 'string' && row.model) call.model = row.model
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
  const currentInputs = new Set()
  for (const [id, index] of inputs) if (index === turns.length - 1) currentInputs.add(id)
  return { calls: history.measurements.size ? byTurn : undefined, currentInputs, latest: byTurn[turns.length] }
}

/** session/load 可能省略空白正文和执行器报错。只接回同一位置、同一输入且没有新答案的失败记录。 */
export function restoreAntigravityFailures(previous, replay) {
  if (!previous.some(entry => entry.errorCode || entry.update?.errorCode)) return
  const before = acpHistoryTurns(previous)
  const loaded = acpHistoryTurns(replay)
  for (let i = loaded.length - 1; i >= 0; i--) {
    const turn = before[i]
    if (!turn || inputText(turn.content) !== inputText(loaded[i].content)) continue
    const end = previous[(before[i + 1]?.start ?? previous.length) - 1]
    const failure = end.kind === 'done' ? end : end.update
    if (!failure?.errorCode || failure.stopReason !== 'error') continue
    const start = loaded[i].start
    const limit = loaded[i + 1]?.start ?? replay.length
    if (replay.slice(start, limit).some(entry => entry.update?.sessionUpdate === 'turn_completed')) continue
    const { answers, tools } = outputs(replay, start, limit)
    if (tools.length || answers.some(answer => answer.text.trim())) continue
    const { errorCode, error, stopReason } = failure
    replay.splice(limit, 0, { kind: 'update', replay: true, time: end.time,
      update: { sessionUpdate: 'turn_completed', stopReason, errorCode, error } })
  }
}
