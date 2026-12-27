import { AcpHostError } from '../errors.mjs'
import { compactEntry, openCodeInput, openCodeResult, openCodeSteer, openCodeStep, openCodeText } from './projection.mjs'
import { openCodeShell, openCodeTool } from './tools.mjs'

export { openCodeContent, openCodeRequestId } from './projection.mjs'

// SSE 不提供对应消息页的水位。仅在 Host 保留消息身份及最后一轮尚未结算的步骤，
// 便于合并取页期间收到的事件，不向网页下发完整的 OpenCode 消息或重放字段。
const snapshots = new WeakMap()

export function openCodeHistoryState(log) {
  const state = snapshots.get(log)
  const steps = new Map()
  for (const [id, step] of state?.steps ?? []) {
    steps.set(id, step.environment ? { ...step, parts: new Map(step.parts), tools: new Map(step.tools) } : step)
  }
  return { ...state, known: new Set(state?.known), steps }
}

function assistant(log, message, state) {
  const { id, time, tokens, finish } = message
  const step = openCodeStep(id, message, time.created)
  Object.assign(step, { completed: time.completed, firstToken: time.firstToken, tokens, finish })
  state.steps.set(id, step)
  const ordinal = { text: 0, reasoning: 0 }
  for (const part of message.content) {
    if (part.type === 'tool') {
      const pending = part.state.status === 'streaming' || part.state.status === 'running'
      const { id: callId, name, time } = part
      // 已完成的调用只留标记。仍在执行的调用需等后续回执补齐结果。
      step.tools.set(callId, pending ? { id: callId, name, time, state: { input: part.state.input, status: part.state.status } } : null)
      log.push(openCodeTool(id, part, time.created, pending))
    } else if (part.type === 'text' || part.type === 'reasoning') {
      const index = ordinal[part.type]++
      if (time.completed == null) step.parts.set(part.type + ':' + index, part.text)
      if (part.text) log.push(openCodeText(step, part.type, index, part.text, part.time?.created ?? time.created))
    }
  }
  return step
}

/** 从旧到新按实际投递顺序还原。一次原生 execution 可以连续消费多轮排队输入，只有最后才写 idle。 */
export function projectOpenCodeMessages(messages, submitted, observed = Date.now(), fileLink) {
  const log = []
  const state = { known: new Set(), steps: new Map(), observed, nativeHeadId: messages.at(-1)?.id }
  let previous, headTurnId
  function finish(time, outcome, error) {
    log.push({ kind: 'done', time, ...openCodeResult(state.steps, state.start, time, outcome, error) })
    state.start = previous = state.compact = undefined
    state.steps.clear()
  }
  for (const message of messages) {
    const { id, type, time } = message
    if (state.known.has(id)) continue
    state.known.add(id)
    if (type === 'user') {
      // 消息表没有 inbox.delivery。工具步之后的输入可以是插话，不能仅因已有助手输出而切轮。
      if (state.start != null && previous?.completed != null && previous.finish === 'stop' && !openCodeSteer(message, submitted)) {
        finish(previous.completed, 'succeeded')
      }
      log.push(openCodeInput(id, message, time.created, state.start != null, submitted, undefined, fileLink))
      state.start ??= time.created
      previous = undefined
    } else if (type === 'assistant') {
      previous = assistant(log, message, state)
    } else if (type === 'idle') {
      finish(time.created, message.outcome, message.error)
      state.idle = time.created
    } else if (type === 'shell') {
      log.push(openCodeShell(message))
    } else if (type === 'compaction') {
      log.push({ ...compactEntry(time.created, true), before: id })
      if (message.status === 'running') state.compact = id
      else {
        state.steps.set(id, { tokens: message.tokens })
        log.push(compactEntry(time.created, false, message.error))
      }
    } else continue
    headTurnId = id
  }
  // 切换模型和 Agent 也追加原生记录。网页核对最后一条对话记录，Host 另存实际末端供提交前复核。
  if (log.length) log.at(-1).headTurnId = headTurnId
  for (const entry of log) entry.replay = true
  snapshots.set(log, state)
  return log
}

/** 最新页先作只读预览，完整历史跨页合并后再划分轮次。翻页游标已包含顺序，不能再传 order。 */
export async function readOpenCodeHistory(client, sessionID, signal, submitted, preview, fileLink) {
  const messages = new Map()
  const cursors = new Set()
  let cursor, observed
  do {
    signal?.throwIfAborted()
    const page = await client.message.list({ sessionID, limit: 100, ...(cursor ? { cursor } : { order: 'desc' }) }, { signal })
    signal?.throwIfAborted()
    observed ??= Date.now()
    for (const message of page.data) if (!messages.has(message.id)) messages.set(message.id, message)
    cursor = page.cursor.next
    if (cursor) {
      if (cursors.has(cursor)) throw new AcpHostError('OpenCode 返回了重复的消息游标，请重新打开会话。', 409)
      if (cursors.size === 0 && preview) preview(projectOpenCodeMessages([...messages.values()].reverse(), submitted, observed, fileLink))
      cursors.add(cursor)
    }
  } while (cursor)
  return projectOpenCodeMessages([...messages.values()].reverse(), submitted, observed, fileLink)
}
