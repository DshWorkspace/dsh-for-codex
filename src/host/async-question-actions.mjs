import { createHash } from 'node:crypto'
import { CodexRpcError, readCodexPages, withCodexReader } from './app-server.mjs'
import { startOnlyQueuedMessage, steerTurn, submissionRuntime } from './conversation-actions.mjs'
import { readLatestTurn } from './live-history.mjs'
import { addressableThread, createThreadSubmissionQueue, readConversationQueue, unarchiveForSubmission,
  waitForThreadActivity } from './thread-runtime.mjs'
import { answeredAsyncQuestions, asyncQuestionItemId, encodeQuestionReplies } from '../shared/question-replies.js'

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function validFields(threadId, turnId, itemId, answers) {
  return [threadId, turnId, itemId].every(value => typeof value === 'string' && value.trim())
    && Array.isArray(answers) && answers.length > 0 && answers.every(entry => Number.isSafeInteger(entry?.index)
      && entry.index >= 0 && typeof entry.answer === 'string' && entry.answer.trim())
    && new Set(answers.map(entry => entry.index)).size === answers.length
}

function userInputs(items) {
  return items.filter(item => item.type === 'userMessage').map(item => item.content)
}

function staleQuestion() {
  return json({ error: '会话已进入新轮次，原问题不再等待回答。' }, 409)
}

/** 从异步提问之后的原生条目识别直接插入同一轮的答复。 */
async function readFollowingAnswers(request, threadId, turnId, itemId) {
  return readCodexPages(async cursor => {
    const page = await request('thread/items/list', { threadId, turnId, limit: 100, sortDirection: 'asc', cursor })
    return { data: userInputs(page.data.map(entry => entry.item)), nextCursor: page.nextCursor }
  }, { type: 'item', itemId })
}

async function readQuestionReplies(request, thread, turnId, itemId, answers, queued = []) {
  const { id: threadId } = thread
  let latest
  let item
  let saved
  if (thread.historyMode === 'legacy') {
    // 旧式历史不提供单条读取和条目游标。最近一轮已包含定位和防重所需的记录。
    latest = await readLatestTurn(request, threadId, 'full')
    if (latest?.id !== turnId) return staleQuestion()
    const position = latest.items.findIndex(entry => entry.id === itemId)
    item = latest.items[position]
    saved = userInputs(latest.items.slice(position + 1))
  } else {
    const { data } = await request('thread/items/read', { threadId, turnId, itemIds: [itemId] })
    item = data.find(entry => entry.turnId === turnId && entry.item.id === itemId)?.item
  }
  if (item?.type !== 'agentMessage' || !item.questions?.length) return json({ error: '该异步提问已从会话移除。' }, 409)
  if (answers.some(({ index }) => index >= item.questions.length)) return json({ error: '答复与原生问题不匹配。' }, 400)
  saved ??= await readFollowingAnswers(request, threadId, turnId, itemId)
  const answered = answeredAsyncQuestions([...queued.map(entry => entry.input), ...saved])
  const replies = answers.toSorted((left, right) => left.index - right.index).map(({ index, answer }) => ({
    questionItemId: asyncQuestionItemId(itemId, index), question: item.questions[index].title, answer: answer.trim(),
  })).filter(reply => !answered.has(reply.questionItemId))
  if (!replies.length || answered.has(itemId)) return json({ submitted: false })

  latest ??= await readLatestTurn(request, threadId, 'notLoaded')
  if (latest?.id !== turnId) return staleQuestion()
  return { latest, replies }
}

async function submit(request, threadId, turnId, itemId, answers, unarchive, signal, steers, requestId, models) {
  // 正在插话的答复可能已离开原生队列，原生历史还没有相同问题的答复记录。
  const awaitingDelivery = steers?.list(threadId).map(({ item }) => item) ?? []
  const original = await addressableThread(request, threadId, unarchive)
  let thread = original
  if (unarchive) {
    // 原生归档线程只能读历史。确认题目仍待答后，才解除归档以读取队列。
    const checked = await readQuestionReplies(request, original, turnId, itemId, answers, awaitingDelivery)
    if (checked instanceof Response) return checked
    thread = await unarchiveForSubmission(request, original)
  }
  // 优先读队列，再读历史，覆盖原生正在领取待发消息的情况。
  const queued = await readConversationQueue(request, threadId)
  const checked = await readQuestionReplies(request, original, turnId, itemId, answers, [...queued, ...awaitingDelivery])
  if (checked instanceof Response) return checked
  const { replies } = checked
  let { latest } = checked
  if (thread.status?.type === 'notLoaded') {
    try {
      await submissionRuntime(request, thread, {}, signal, undefined, models)
    } catch (error) {
      if (error instanceof CodexRpcError) return json({ error: `加载会话失败，答复尚未入队。${error.message}` }, 409)
      return json({ error: '未收到加载会话的确认，答复尚未入队。' }, 503)
    }
    latest = await readLatestTurn(request, threadId, 'notLoaded')
    if (latest?.id !== turnId) return staleQuestion()
  }

  const identity = JSON.stringify([threadId, ...replies.map(reply => reply.questionItemId)])
  // 浏览器提前发布气泡，通过本次提交 ID 和原生历史交接。原有调用方仍使用稳定的问题身份。
  const clientUserMessageId = requestId ?? `dsh-codex-question-${createHash('sha256').update(identity).digest('hex')}`
  const input = [{ type: 'text', text: encodeQuestionReplies(replies), text_elements: [] }]
  if (latest.status === 'inProgress') {
    try {
      await steerTurn(request, { threadId, clientUserMessageId, input, expectedTurnId: turnId })
      return json({ submitted: true })
    } catch (error) {
      // 原生明确拒绝才允许排队。重新确认最近轮次，避免把旧题的答复提交给新的轮次。
      if (error.data?.reason !== 'steer-unavailable') throw error
      latest = await readLatestTurn(request, threadId, 'notLoaded')
      if (latest?.id !== turnId) return staleQuestion()
    }
  }
  if (thread.status?.type !== 'notLoaded') await submissionRuntime(request, thread, {}, signal, undefined, models)
  const { queuedSubmission } = await request('thread/queue/add', { threadId, clientUserMessageId, input })
  const { queuedForLater } = queuedSubmission?.id
    ? await startOnlyQueuedMessage(request, threadId, queuedSubmission.id, Boolean(requestId)) : {}
  if (thread.status?.type === 'notLoaded') await waitForThreadActivity(request, threadId, signal)
  return json({ submitted: true, ...(queuedForLater && { queuedForLater }) })
}

/** 从已保存的原生问题构建答复。网页并发只限制同一条提问的提交。 */
export function createAsyncQuestionActionRoute(socketPath, ownerSignal, submitThread = createThreadSubmissionQueue(), steers, models) {
  const submitting = new Set()
  return {
    path: '/api/codex/async-question-answer',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const type = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') return json({ error: '只接受 JSON 请求。' }, 415)
      const { threadId, turnId, itemId, answers, unarchive, clientUserMessageId } = (await request.json().catch(() => null)) ?? {}
      if (!validFields(threadId, turnId, itemId, answers)
        || (clientUserMessageId !== undefined && (typeof clientUserMessageId !== 'string' || !clientUserMessageId.trim()))) {
        return json({ error: '异步问题或答案格式无效。' }, 400)
      }
      const key = JSON.stringify([threadId, itemId])
      if (submitting.has(key)) return json({ error: '这条提问已有答复正在提交。' }, 409)
      submitting.add(key)
      try {
        const signal = ownerSignal ? AbortSignal.any([request.signal, ownerSignal]) : request.signal
        return await submitThread(threadId, () => withCodexReader(socketPath, signal, rpc =>
          submit(rpc, threadId, turnId, itemId, answers, unarchive === true, signal, steers, clientUserMessageId, models)))
      } catch (error) {
        if (error instanceof CodexRpcError) {
          const reason = error.data?.reason
          return json({ error: error.message, ...(reason && { reason }) }, reason ? 409
            : error.code === -32600 || error.code === -32602 ? 400 : 502)
        }
        return json({ error: '无法确认答案是否送达。请检查 Codex 会话与待发队列。' }, 503)
      } finally {
        submitting.delete(key)
      }
    },
  }
}
