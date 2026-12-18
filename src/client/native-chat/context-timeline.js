import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'

function composition({ system = 0, tools = 0, user = 0, assistant = 0, tool = 0, inject = 0, assistantCallTokens = 0 } = {}) {
  return { system, tools, user, assistant, tool, inject, skill: 0, assistantCallTokens,
    assistantAnswerTokens: assistant - assistantCallTokens, total: system + tools + user + assistant + tool + inject }
}

// 这里只给浏览器提供预览和关联键。原文、参数和工具结果由 dsh-context 按 seq 从同一份聊天窗口读取。
function messageNode(event, message, call) {
  const cat = message.role
  const content = message.content.filter(block => block.type === 'text')
  const text = content.find(block => block.text)?.text
  if (cat === 'assistant' && !text) return
  const tokens = content.length ? estimateMessage({ role: cat, content }) : 0
  return { seq: event.seq, time: event.time, cat, tokens, text: text?.slice(0, 160),
    ...(call && { tool: call.name, err: message.isError }) }
}

/** 只把已落定的聊天节点交给上下文浏览器。聊天步号与模型调用编号相互独立。 */
function chatWindow(entries, headers) {
  const turns = new Map()
  const nodes = []
  const tools = new Map()
  let row
  let inputs = 0
  let answers = 0
  for (const { event } of entries) {
    const { type, data } = event
    if (type === 'turn/start') {
      row = { start: event.seq, byId: new Map(), byCall: new Map(), compactions: [], headers: headers.get(data.codexTurnId) }
      turns.set(data.codexTurnId, row)
      tools.clear()
    } else if (type === 'compaction/end') {
      row.compactions.push(event)
    } else if (type === 'tool/call') {
      tools.set(data.callId, data)
      const header = row.headers?.get(data.callId)
      if (header && !row.byCall.has(header.number)) row.byCall.set(header.number, event)
    } else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
      const message = type === 'user/message' ? data : data.message
      // relay 的显示文本含类型和加密提示，不属于用户提供的模型输入。
      if (message.source?.kind === 'agent-message') continue
      const node = messageNode(event, message, tools.get(message.toolCallId))
      if (!node) continue
      if (node.cat === 'user') inputs++
      if (node.cat === 'assistant') answers++
      row.byId.set(message.id, event)
      nodes.push({ id: message.id, node })
    }
  }
  return { turns, nodes, inputs, answers }
}

// 分页未到达或某次模型调用没有可见输出时，按原生调用顺序在相邻锚点间定位。
// 不占用已加载消息的 seq，避免把别的回复当成本次调用的正文。
function positionRecords(records, entries) {
  // 未加载的轮次整体排在首条聊天事件之前。补页后改用该轮真实的消息锚点。
  const start = entries[0]?.event.seq ?? 0
  const end = (entries.at(-1)?.event.seq ?? start) + 1
  let first = records.findIndex(record => record.seq != null)
  if (first === -1) first = records.length
  for (let i = 0; i < first; i++) records[i].seq = start - first + i
  let before = start - 1
  for (let i = first; i < records.length;) {
    const record = records[i]
    if (record.seq > before) {
      before = record.seq
      i++
      continue
    }
    let next = i + 1
    while (next < records.length && !(records[next].seq > before)) next++
    const after = records[next]?.seq ?? end
    // 没有可见输出时只需要顺序，使用紧挨下一锚点的空隙，避免指向无关的聊天正文。
    const step = Math.min(1, after - before) / (next - i + 1)
    for (let j = i; j < next; j++) records[j].seq = after - (next - j) * step
    i = next
  }
}

function requestRecord(call, turn, row) {
  const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens = 0, outputTokens } = call.usage
  const anchor = row?.byId.get(call.messageId) ?? row?.byCall.get(call.index + 1)
  return { ...composition(call.context), turn, step: call.index + 1, seq: anchor?.seq, time: call.time ?? anchor?.time,
    prompt: uncachedInputTokens + (cacheReadTokens ?? 0) + cacheWriteTokens, cacheRead: cacheReadTokens, output: outputTokens }
}

/** dsh-context 的完整投影不带 detailRev。带版本的摘要会让插件改向 DSH 原生会话查询明细。 */
export function contextTimeline(entries, contexts, calls, headers, current) {
  const chat = chatWindow(entries, headers)
  return timeline(entries, chat, contexts, calls, current)
}

function timeline(entries, chat, contexts, calls, current) {
  const requests = []
  const events = []
  const records = []
  const retained = new Map()
  let toolCalls = 0
  let generatedReasoning
  for (const [id, { turn, compactions = [] }] of contexts) {
    const row = chat.turns.get(id)
    if (row) records.push({ seq: row.start })
    const steps = calls.get(id) ?? []
    let next = 0
    for (let index = 0; index <= steps.length; index++) {
      while (next < compactions.length && compactions[next].after === index) {
        const marker = row?.compactions[next]
        const saved = compactions[next++]
        const event = { kind: 'compaction', turn, seq: saved.seq ?? marker?.seq, time: saved.time ?? marker?.time }
        retained.set(event, new Set(saved.retained))
        events.push(event)
        records.push(event)
      }
      const call = steps[index]
      if (!call) continue
      if (call.reasoningTokens != null) generatedReasoning = (generatedReasoning ?? 0) + call.reasoningTokens
      toolCalls += call.tools?.length ?? 0
      if (!call.usage) continue
      const request = requestRecord(call, turn, row)
      requests.push(request)
      records.push(request)
    }
  }
  positionRecords(records, entries)

  const nodes = []
  const archive = []
  for (const { id, node } of chat.nodes) {
    const removed = events.find(event => event.seq > node.seq && !retained.get(event).has(id))
    if (removed) archive.push({ ...node, gone: removed.seq })
    else nodes.push(node)
  }
  return { ok: true, current: composition(current), requests, events, nodes, archive, droppedNodes: 0,
    humanInputs: chat.inputs, answers: chat.answers, toolCalls, generatedReasoning,
    counts: { turns: contexts.size, steps: requests.length, events: events.length, compactions: events.length, prunes: 0, injects: 0 } }
}

/** ACP 没有系统提示和工具定义快照。只累计已展示的正文，调用的分类截在首个输出之前。 */
export function acpContextTimeline(entries, details = new Map()) {
  const calls = new Map()
  const headers = new Map()
  const anchors = new Map()
  for (const [id, rows] of details) {
    const tools = new Map()
    headers.set(id, tools)
    calls.set(id, rows.map(row => {
      const call = { ...row }
      if (call.messageId) anchors.set(call.messageId, call)
      for (const { id } of call.tools ?? []) {
        tools.set(id, { number: call.index + 1 })
        anchors.set(id, call)
      }
      return call
    }))
  }
  const chat = chatWindow(entries, headers)
  const nodes = new Map(chat.nodes.map(({ node }) => [node.seq, node]))
  const contexts = new Map()
  let current = {}
  let turn, steps, next, toolCalls = 0
  function advance(end, marker) {
    while (next < end) {
      const call = steps[next++]
      call.context = { ...current }
      if (call.compaction) {
        turn.compactions.push({ after: next, time: call.time, seq: marker?.seq, retained: [] })
        current = {}
      }
    }
  }
  for (const { event } of entries) {
    const { data, type, seq } = event
    if (type === 'turn/start') {
      turn = { turn: data.turn, compactions: [] }
      contexts.set(data.codexTurnId, turn)
      steps = calls.get(data.codexTurnId) ?? []
      next = 0
    } else if (type === 'compaction/end') {
      const index = steps.findIndex((call, i) => i >= next && call.compaction)
      if (index >= 0) advance(index + 1, event)
      else {
        turn.compactions.push({ after: next, time: event.time, seq, retained: [] })
        current = {}
      }
    } else if (type === 'turn/end') advance(steps.length)
    else {
      const call = anchors.get(data.callId ?? data.message?.id)
      if (call) advance(call.index + 1)
      if (type === 'tool/call') {
        toolCalls++
        const tokens = estimateMessage({ role: 'assistant', content: [
          { type: 'tool-call', name: data.name, arguments: data.arguments },
        ] })
        current.assistantCallTokens = (current.assistantCallTokens ?? 0) + tokens
        current.assistant = (current.assistant ?? 0) + tokens
      }
      const node = nodes.get(seq)
      if (node) current[node.cat] = (current[node.cat] ?? 0) + node.tokens
    }
  }
  if (turn) advance(steps.length)
  return { ...timeline(entries, chat, contexts, calls, current), toolCalls }
}
