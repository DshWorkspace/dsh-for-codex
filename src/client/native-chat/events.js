import { inlineAttachmentId } from './attachments.js'
import { cancelledToolId, projectQuestionReply, projectTool } from './tools.js'
import { projectQuestionHistory, questionReplyContent, turnQuestions } from './questions.js'
import { projectFileLinks } from './file-links.js'
import { projectVisualizeReferences } from './visualize.js'
import { agentRelay, subagentActivityEvent, subagentActivityKinds } from './subagent-activity.js'
import { goalCommandObjective } from '../../shared/user-input.js'
import { fileAttachmentOf, splitFileAttachmentInput } from '../../shared/file-attachments.js'
import { displayThreadReferenceText } from '../../shared/thread-references.js'

// 最新页从固定位置向前分配序号，为后续向前分页留下空间，已发布序号无需重排。
const newestHistoryBoundary = 2 ** 32

function milliseconds(seconds) {
  return Number.isFinite(seconds) ? seconds * 1000 : undefined
}

function textBlock(text) {
  return { type: 'text', text }
}

function userBlock(part, image) {
  if (part.type === 'text') return textBlock(displayThreadReferenceText(part.text))
  if (image) return { type: 'image', attachment: image.attachment }
  return textBlock(part.path || part.name || (part.type === 'image' ? '图片附件' : part.type))
}

/** 待发和已发送的原生用户内容共用附件投影。 */
export function projectUserContent(id, content, attachments, fileLocation) {
  return content.flatMap((original, index) => splitFileAttachmentInput(original).map(part => {
    const file = fileAttachmentOf(part)
    if (file) {
      const downloadUrl = fileLocation && `api/codex/file-download?${new URLSearchParams({
        ...fileLocation, attachmentId: file.attachmentId, name: file.name,
      })}`
      return { type: 'file', attachment: { ...file, ...(downloadUrl && { downloadUrl }) } }
    }
    return userBlock(part, attachments?.get(inlineAttachmentId(id, index)))
  }))
}

function questionMarkdown(questions) {
  const literal = text => text.replace(/[\\`*_{}\[\]()#+\-.!|><]/g, '\\$&')
  return questions.map(({ title, options }) => {
    const line = `**${literal(title)}**`
    if (!options?.length) return line
    return `${line}\n\n${options.map(option => `- ${literal(option)}`).join('\n')}`
  }).join('\n\n')
}

function renderChatMarkdown(text, item, cwd) {
  return projectFileLinks(item.type === 'agentMessage' ? projectVisualizeReferences(text) : text, cwd)
}

function assistantBlock(item, cwd, renderMarkdown) {
  if (item.type === 'reasoning') {
    const text = item.summary?.join('\n\n')
    return text?.trim() ? { type: 'reasoning', text } : undefined
  }
  const nativeText = item.review ?? item.text
  const text = nativeText?.trim() ? renderMarkdown(nativeText, item, cwd) : undefined
  const questions = item.type === 'agentMessage' ? item.questions : undefined
  if (!questions?.length) return text && textBlock(text)

  // Codex 异步提问会把同一份题面和选项预先写入正文；独立正文和只含结构化题目的旧记录仍需补齐题面。
  const nativeQuestionText = questions.map(({ title, options }) =>
    [title, ...(options ?? []).map(option => `- ${option}`)].join('\n')).join('\n\n')
  if (text && nativeText.trim() === nativeQuestionText.trim()) return textBlock(text)

  const markdown = questionMarkdown(questions)
  return textBlock(text ? `${text}\n\n${markdown}` : markdown)
}

function turnEndReason({ status, error }) {
  if (status === 'failed') {
    return { kind: 'error', error: { code: 'UNKNOWN', message: error?.message ?? 'Codex 轮次执行失败。' } }
  }
  if (status === 'interrupted') return { kind: 'aborted', reason: { kind: 'legacy' } }
  return { kind: 'completed' }
}

function itemTime(item) {
  return item.completedAtMs ?? item.startedAtMs ?? Infinity
}

function applyCancellation(item, match) {
  if (!match || item.type !== 'commandExecution' || item.status !== 'inProgress') return item
  // 有启动记录却缺少原生完成事件时，沿用命令的身份和已收到的输出。
  if (match.native !== item) {
    match.native = item
    match.completed = { ...item, status: 'failed', completedAtMs: match.call.completedAtMs,
      aggregatedOutput: [item.aggregatedOutput, match.call.output].filter(Boolean).join('\n') }
  }
  return match.completed
}

// 收到的 Agent 消息和未进入原生历史的取消调用共用时间锚点、迟到去重和增量检查点。
function mergeRolloutItems(items, cancelled, received, firstChanged, previous) {
  let state = previous
  let nativeFrom = 0
  let hadTailRecovery = false
  if (state?.calls !== cancelled || state?.received !== received) {
    const pending = new Map()
    for (const call of cancelled ?? []) {
      pending.set(call.id, { id: call.id, call, item: { ...call, type: 'cancelledToolCall', id: cancelledToolId(call.id) } })
    }
    for (const message of Object.values(received ?? {})) {
      pending.set(message.id, { id: message.id, item: { ...message, type: 'agentRelay' } })
    }
    const matched = new Map()
    for (const [index, item] of items.entries()) {
      const entry = pending.get(item.id)
      if (!entry) continue
      pending.delete(item.id)
      if (entry.call) matched.set(index, entry)
    }
    const recovered = [...pending.values()].sort((a, b) => itemTime(a.item) - itemTime(b.item))
    state = { calls: cancelled, received, matched, pending, recovered, recoveredThrough: [], items: [], untimedTail: 0 }
  } else {
    const { matched, pending, recoveredThrough, untimedTail } = state
    hadTailRecovery = state.recovered.length > (recoveredThrough[untimedTail - 1] ?? 0)
    nativeFrom = Math.min(firstChanged, recoveredThrough.length, items.length)
    if (pending.size) {
      const pendingCount = pending.size
      for (let index = nativeFrom; index < items.length; index++) {
        const id = items[index].id
        const entry = pending.get(id)
        if (!entry) continue
        // 同 ID 的原生条目晚到时，从旧补录位置移除副本，之前的插入计数仍然有效。
        nativeFrom = Math.min(nativeFrom, entry.before)
        pending.delete(id)
        if (entry.call) matched.set(index, entry)
      }
      if (pending.size !== pendingCount) state.recovered = state.recovered.filter(entry => pending.has(entry.id))
    }
  }

  const { matched, recovered, recoveredThrough, items: merged } = state
  let untimedTail = items.length
  if (recovered.length) {
    const knownTail = state.untimedTail
    // 没有更晚的可靠时间时，剩余补录在最后一个时间锚点之后、无时间的尾部之前。保留轮首用户输入。
    const keepAnchor = knownTail <= nativeFrom
    const scanFrom = keepAnchor ? nativeFrom : 0
    untimedTail = keepAnchor ? knownTail : 0
    for (let i = items.length - 1; i >= scanFrom; i--) {
      const item = applyCancellation(items[i], matched.get(i))
      if (!Number.isFinite(itemTime(item)) && !(i === 0 && item.type === 'userMessage')) continue
      untimedTail = i + 1
      break
    }
    // 真实的时间锚点变化才会影响旧的无时间区间。普通追加继续使用已发布的顺序。
    if (untimedTail < knownTail || (untimedTail > knownTail && hadTailRecovery)) {
      nativeFrom = Math.min(nativeFrom, untimedTail, knownTail)
    }
  }
  state.untimedTail = untimedTail
  // 每个原生条目记下已经插入的补录数量，恢复时直接跳过稳定前缀。
  let recoveredIndex = recoveredThrough[nativeFrom - 1] ?? 0
  let index = nativeFrom + recoveredIndex
  let changedAt = index
  function append(item) {
    if (changedAt === index && merged[index] === item) changedAt++
    merged[index++] = item
  }
  function insertRecovered(before) {
    const entry = recovered[recoveredIndex++]
    entry.before = before
    append(entry.item)
  }
  for (let nativeIndex = nativeFrom; nativeIndex < items.length; nativeIndex++) {
    const item = applyCancellation(items[nativeIndex], matched.get(nativeIndex))
    const time = itemTime(item)
    while (recoveredIndex < recovered.length && (nativeIndex === untimedTail
      || (Number.isFinite(time) && itemTime(recovered[recoveredIndex].item) < time))) {
      insertRecovered(nativeIndex)
    }
    append(item)
    recoveredThrough[nativeIndex] = recoveredIndex
  }
  while (recoveredIndex < recovered.length) insertRecovered(items.length)
  merged.length = index
  recoveredThrough.length = items.length
  return { state, from: state === previous && firstChanged > 0 ? changedAt : 0 }
}

function turnEvents(turn, number, {
  provider = 'codex', model = '', createdAt, attachments, cancelledToolCalls, turnWorkingDirectories, turnImageViews,
  turnAgentMessages, goalInputs, goalCompletions, renderMarkdown = renderChatMarkdown, liveTurns, fileThreadId, previews,
  questionHistory = projectQuestionHistory([turnQuestions(turn)]),
}, firstChanged = 0) {
  const source = { kind: 'model', provider, model }
  const cancelled = cancelledToolCalls?.get(turn.id)
  const { received, sent } = turnAgentMessages?.[turn.id] ?? {}
  const cwd = turnWorkingDirectories?.[turn.id]
  const goalInput = goalInputs?.[turn.id]
  const goalCompletion = goalCompletions?.[turn.id]
  const previous = liveTurns?.get(turn.id)
  const checkpoints = previous?.checkpoints ?? (turn.status === 'inProgress' && liveTurns ? [] : undefined)
  let items = turn.items
  let rolloutMerge
  if (cancelled?.length || received) {
    const merged = mergeRolloutItems(items, cancelled, received, firstChanged, previous?.rolloutMerge)
    rolloutMerge = merged.state
    items = rolloutMerge.items
    firstChanged = merged.from
  } else if (previous?.rolloutMerge) {
    firstChanged = 0
  }
  let from = previous ? Math.min(firstChanged, checkpoints.length) : 0
  // 成功结束时，旧记录中尚未确认完成的压缩也会生成结束事件。
  if (turn.status === 'completed') from = Math.min(from, previous?.openCompactionIndex ?? Infinity)
  const events = []
  function emit(type, time, data, surfaceOp) {
    events.push({ type, time, data, ...(surfaceOp && { surfaceOp }) })
  }

  const explicitStart = milliseconds(turn.startedAt)
  let firstTimedIndex = previous?.firstTimedIndex ?? Infinity
  if (explicitStart == null && from <= firstTimedIndex) {
    firstTimedIndex = Infinity
    for (let index = from; index < items.length; index++) {
      const { startedAtMs, completedAtMs } = items[index]
      if (startedAtMs == null && completedAtMs == null) continue
      firstTimedIndex = index
      break
    }
  }
  const firstTimedItem = items[firstTimedIndex]
  const startedAt = explicitStart ?? firstTimedItem?.startedAtMs
    ?? firstTimedItem?.completedAtMs ?? milliseconds(createdAt) ?? 0

  let goalMessageId = goalInput?.messageId
  let goalItemIndex = previous?.goalItemIndex ?? Infinity
  let syntheticGoal
  if (goalInput && !goalMessageId) {
    if (from <= goalItemIndex) {
      goalItemIndex = Infinity
      for (let index = from; index < items.length; index++) {
        const item = items[index]
        if (item.type !== 'userMessage' || goalCommandObjective(item.content) !== goalInput.objective) continue
        goalItemIndex = index
        break
      }
    }
    goalMessageId = items[goalItemIndex]?.id
    if (!goalMessageId) {
      goalMessageId = `codex:goal:${turn.id}`
      syntheticGoal = { type: 'userMessage', id: goalMessageId, startedAtMs: goalInput.time ?? startedAt,
        content: [textBlock(`/goal ${goalInput.objective}`)] }
    }
  }
  const turnIdentity = { turn: number, codexTurnId: turn.id }
  if (startedAt !== previous?.startedAt || goalMessageId !== previous?.goalMessageId) from = 0
  if (from === 0) emit('turn/start', startedAt, turnIdentity)

  // 每条原生记录保存后续投影所需的步号、时间和事件位置。改写时从首条变化恢复。
  let { offset = 0, step = 0, activity = false, hasUserInput = false, hasCompaction = false,
    lastTime = startedAt } = checkpoints?.[from - 1] ?? {}
  if (checkpoints) checkpoints.length = from
  const coordinates = () => ({ turn: number, step })
  function beginItem(start, end, startsMessage) {
    // DSH 每步容纳一条助手消息。预览和正式记录共用分步规则，首步保留轮首输入。
    if (step === 0 || (activity && startsMessage)) {
      if (step > 0) emit('step/end', lastTime, coordinates())
      step++
      emit('step/start', start, coordinates())
      activity = false
    }
    lastTime = end
  }

  function projectItem(item) {
    if (item.type === 'subAgentActivity' && item.kind === 'interacted') {
      const call = sent?.[item.id]
      if (!call) return
      // 原生交互确认目标路径。仅有发起记录时，调用仍可能失败。
      item = { ...item, type: 'collabAgentToolCall', tool: call.tool, status: 'completed',
        prompt: call.text, encrypted: call.encrypted, receiverThreadIds: [item.agentThreadId] }
    }
    const isSubagentActivity = item.type === 'subAgentActivity'
    if (isSubagentActivity && !subagentActivityKinds.includes(item.kind)) return
    const isUser = item.type === 'userMessage'
    const replies = isUser ? questionHistory.get(item) : undefined
    const reviewPhase = item.type === 'enteredReviewMode' ? 'commentary' : item.type === 'exitedReviewMode' ? 'final_answer' : undefined
    const isAssistant = item.type === 'agentMessage' || item.type === 'reasoning' || item.type === 'plan' || reviewPhase != null
    const block = isAssistant ? assistantBlock(item, cwd, renderMarkdown) : undefined
    if (isAssistant && !block) return

    const start = item.startedAtMs ?? item.completedAtMs ?? lastTime
    const end = item.completedAtMs ?? start
    beginItem(start, end, isAssistant || isUser)

    if (item.type === 'agentRelay') {
      emit('user/message', end, agentRelay(item), 'append')
      return
    }
    if (item.type === 'codexQuestionReply') {
      emit('user/message', end, { id: item.id, role: 'user', content: [textBlock(JSON.stringify(questionReplyContent(item.replies)))],
        source: { kind: 'user-question-reply', callId: item.itemId, outcome: 'answered', rpcId: item.clientId },
      }, 'append')
      activity = true
      return
    }
    if (isUser) {
      if (!replies) {
        const fileLocation = fileThreadId && { threadId: fileThreadId, turnId: turn.id, itemId: item.id }
        const content = projectUserContent(item.id, item.content, attachments, fileLocation)
        const message = { id: item.id, role: 'user', content, source: { kind: 'user', ...(item.clientId && { rpcId: item.clientId }),
          ...(goalMessageId && item.id === goalMessageId && { codexGoal: true }) } }
        if (hasUserInput) {
          // Codex 的轮内追加已被正式接纳。DSH 用 next-step 的领取记录识别同一个用户气泡为插话。
          emit('agent/inbox/spliced', start, { target: 'next-step', start: 0, inserted: [message] })
          emit('agent/inbox/spliced', start, { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
        }
        emit('user/message', start, message, 'append')
        hasUserInput = true
        return
      }
      hasUserInput = true
    }
    activity = true
    if (isSubagentActivity) {
      const { id, kind, agentThreadId, agentPath } = item
      emit(subagentActivityEvent, end, { ...coordinates(), id, kind, agentThreadId, agentPath })
      return
    }
    if (item.type === 'contextCompaction') {
      hasCompaction = true
      // 使用 DSH 自带的压缩行，完成时间来自原生条目。旧记录也可用成功结束的轮次确认完成。
      const data = { ...coordinates(), compactionId: item.id }
      emit('compaction/start', start, data)
      if (item.completedAtMs != null || turn.status === 'completed') emit('compaction/end', end, data)
      return
    }
    if (isAssistant) {
      const phase = reviewPhase ?? item.phase
      emit('assistant/message', end, {
        ...coordinates(),
        message: { id: item.id, role: 'assistant', content: [block], source },
        stream: [],
        ...(phase != null && { codexPhase: phase }),
      }, 'append')
      return
    }

    const { name, args, output, meta, isError } = replies ? projectQuestionReply(replies, item.clientId)
      : projectTool(item, cwd, turnImageViews?.[turn.id]?.[item.id], turn.id)
    // 事件时间可借用相邻条目的时间。统计归属和计时只认工具自己的原生时间。
    const codexTool = { id: item.id, type: item.type, startedAtMs: item.startedAtMs }
    emit('tool/call', start, { ...coordinates(), callId: item.id, name, arguments: JSON.stringify(args), codexTool })
    if (item.status === 'inProgress') return
    emit('tool/result', end, {
      ...coordinates(),
      codexCompletedAtMs: item.completedAtMs,
      message: {
        id: item.id,
        role: 'tool',
        content: [textBlock(output)],
        source: { kind: 'tool', callId: item.id },
        toolCallId: item.id,
        isError,
      },
      ...(meta && { meta }),
    }, 'append')
  }

  if (from === 0 && syntheticGoal) projectItem(syntheticGoal)
  let openCompactionIndex = previous?.openCompactionIndex ?? Infinity
  if (from <= openCompactionIndex) openCompactionIndex = Infinity
  for (let index = from; index < items.length; index++) {
    const item = items[index]
    projectItem(item)
    checkpoints?.push({ offset: offset + events.length, step, activity, hasUserInput, hasCompaction, lastTime })
    if (item.type === 'contextCompaction' && item.completedAtMs == null) openCompactionIndex = Math.min(openCompactionIndex, index)
  }
  if (checkpoints && turn.status === 'inProgress') {
    liveTurns.set(turn.id, { checkpoints, firstTimedIndex, startedAt, goalMessageId, goalItemIndex, openCompactionIndex, rolloutMerge })
  } else liveTurns?.delete(turn.id)

  // 预览只占用显示窗口的末尾，不写进原生条目检查点。历史补齐时从原来的步骤重新接续。
  if (previews) {
    for (const { itemId, startedAtMs, text } of previews) {
      beginItem(startedAtMs, startedAtMs, true)
      emit('assistant/live-chunk', startedAtMs, { ...coordinates(), attemptId: itemId, chunk: textDelta(text) })
      activity = true
    }
  }
  if (turn.status !== 'inProgress') {
    if (step > 0) emit('step/end', lastTime, coordinates())
    emit('turn/end', milliseconds(turn.completedAt) ?? lastTime, {
      ...turnIdentity,
      reason: turnEndReason(turn),
      ...(hasCompaction && turn.status === 'completed' && { codexCompacted: true }),
      ...(turn.durationMs != null && { codexDurationMs: turn.durationMs }),
      ...(goalCompletion && { codexGoalCompletion: goalCompletion }),
      ...(turn.error && { codexError: turn.error }),
    })
  }
  return { offset, events }
}

function textDelta(text) {
  return { type: 'text-delta', index: 0, text }
}

function eventEntries(events, start) {
  return events.map((event, index) => ({
    type: event.type === 'assistant/live-chunk' ? 'transient' : 'event', event: { ...event, seq: start + index },
  }))
}

/** 连续文字直接追加到同一助手步骤。历史插入或前缀替换仍走正常的轮次投影。 */
export function projectTextDelta(previous, { itemId, delta }) {
  if (!delta || previous?.type !== 'transient' || previous.event.data.attemptId !== itemId) return
  const { event } = previous
  return { type: 'transient', event: { ...event, seq: event.seq + 1, time: Date.now(),
    data: { ...event.data, chunk: textDelta(delta) } } }
}

/** 从首个变化的原生条目继续转换，给出应替换的事件后缀及其位置。 */
export function projectCodexTurnUpdate(turn, { firstSeq, beforeTurn = newestHistoryBoundary, ...options }, firstChanged) {
  const { offset, events } = turnEvents(turn, beforeTurn - 1, options, firstChanged)
  return { offset, entries: eventEntries(events, (firstSeq ?? newestHistoryBoundary - events.length) + offset) }
}

/** 将按时间正序排列的 Codex 轮次投影为原版 DSH Conversation 的内存事件窗口。 */
export function projectCodexTurns(turns, {
  beforeSeq = newestHistoryBoundary,
  beforeTurn = newestHistoryBoundary,
  firstSeq,
  ...options
} = {}) {
  const firstTurn = beforeTurn - turns.length
  options.questionHistory ??= projectQuestionHistory(turns.map(turnQuestions))
  const events = turns.flatMap((turn, index) => turnEvents(turn, firstTurn + index, options).events)
  return eventEntries(events, firstSeq ?? beforeSeq - events.length)
}
