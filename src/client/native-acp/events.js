import { acpChanges, contentBlocks, observeTerminal } from './content.js'
import { projectFileLinks } from '../native-chat/file-links.js'
import { acpHistoryTurns, acpTurnEnded } from '../../shared/acp-history.js'

function appendChunk(blocks, type, text) {
  const last = blocks.at(-1)
  if (last?.type === type) last.text += text
  else blocks.push({ type, text })
}

function reasonOf({ stopReason, error }) {
  if (stopReason === 'error' && !error) error = 'Agent 未能完成此轮任务。'
  if (error) return { kind: 'error', error: { code: 'UNKNOWN', message: error.message ?? String(error) } }
  if (stopReason === 'cancelled') return { kind: 'aborted', reason: { kind: 'legacy' } }
  if (stopReason === 'refusal') return { kind: 'blocked' }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'completed' }
}

function toolOutput(call, terminals) {
  const terminal = call.content?.find(item => item.type === 'terminal')
  const output = call._meta?.terminal_output?.data ?? terminals.get(terminal?.terminalId)
  if (output) return output
  const text = call.content?.flatMap(item =>
    item.type === 'content' && item.content?.type === 'text' ? [item.content.text] : []).join('\n')
  return text || (call.rawOutput === undefined ? '' : typeof call.rawOutput === 'string' ? call.rawOutput : JSON.stringify(call.rawOutput))
}

/** 把 Agent 重放及在线更新交给同一原生 DSH 对话投影，按请求 ID 合并网页输入与 Agent 回显。 */
export function projectAcpEvents(log, status, provider, attachments = new Map(), cwd, history = acpHistoryTurns(log)) {
  const starts = new Set(history.map(turn => turn.start))
  const terminals = new Map()
  const messages = new Map()
  const sent = new Set(log.filter(entry => entry.kind === 'steer').map(entry => entry.requestId))
  const children = new Map()
  const turns = []
  let turn
  function open(time, requestId) {
    turn = { time, requestId, items: [], tools: new Map() }
    turns.push(turn)
    return turn
  }
  function finish(time, reason) {
    if (!turn) return
    turn.end = { time, reason }
    turn = undefined
  }
  function textItem(kind, time, type, text) {
    const items = (turn ?? open(time)).items
    if (items.at(-1)?.kind !== kind) items.push({ kind, time, blocks: [] })
    appendChunk(items.at(-1).blocks, type, text)
  }
  for (const [position, entry] of log.entries()) {
    const { time, update } = entry
    const blocks = () => contentBlocks(entry, 'acp:' + position, attachments)
    if (starts.has(position)) {
      finish(time, { kind: 'completed' })
      messages.clear()
    }
    if (entry.kind === 'prompt' || entry.kind === 'steer') {
      const current = turn ?? open(time, entry.kind === 'prompt' ? entry.requestId : undefined)
      current.items.push({ kind: 'user', time, position, blocks: blocks(), rpcId: entry.requestId, steer: entry.kind === 'steer' })
      continue
    }
    if (entry.kind === 'done') {
      finish(time, reasonOf(entry))
      continue
    }
    if (!update) continue
    const kind = update.sessionUpdate
    if (update.childSessionId) {
      const child = children.get(update.childSessionId)
      if (child && ['agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'tool_call'].includes(kind)) {
        child.call.rawOutput += update.title ? '\n' + update.title + '\n' : blocks().map(block => block.text).join('')
        child.updatedAt = time
      }
      continue
    }
    const air = update._meta?.jetbrains?.air
    if (air?.sessionFailure?.title) textItem('assistant', time, 'text', air.sessionFailure.title)
    const changed = air?.agentFileChangeReport?.paths
    if (changed?.length && turn) {
      const shown = new Set([...turn.tools.values()].flatMap(item => acpChanges(item.call.content, cwd).map(file => file.path)))
      const missing = changed.filter(path => !shown.has(path))
      if (missing.length) textItem('assistant', time, 'text', '\n\n' + missing.map(path => '- ' + path).join('\n'))
    }
    switch (kind) {
      case 'diff_review': {
        const current = turn ?? open(time)
        current.items.push({ kind: 'tool', time, updatedAt: time,
          call: { ...update, title: 'Review', toolCallId: 'changes:' + position, status: 'completed' } })
        break
      }
      case 'plan_kept': {
        const current = turn ?? open(time)
        current.items.push({ kind: 'assistant', time, plan: true, blocks: [{ type: 'text', text: update.content }] })
        break
      }
      case 'turn_completed':
      case 'state_update':
        if (entry.replay && acpTurnEnded(entry)) finish(time, reasonOf({ stopReason: update.stopReason ?? update.stop_reason }))
        break
      case 'terminal_update':
      case 'terminal_output_chunk':
        observeTerminal(terminals, update)
        break
      case 'interjection':
        if (!sent.has(update.interjectionId) && update.text) {
          const current = turn ?? open(time)
          current.items.push({ kind: 'user', time, position, steer: true, blocks: [{ type: 'text', text: update.text }] })
        }
        break
      case 'subagent_update':
      case 'subagent_spawned':
      case 'subagent_finished':
      case 'subagent_state_update': {
        const id = update.subagentSessionId ?? update.subagent_id ?? update.sessionId
        if (!id) break
        let child = children.get(id)
        if (!child) {
          child = { kind: 'tool', time, call: { toolCallId: 'subagent:' + id, rawOutput: '', rawInput: { sessionId: id } } }
          children.set(id, child)
          const current = turn ?? open(time)
          current.items.push(child)
        }
        child.updatedAt = time
        child.call.title = update.title ?? update.description ?? update.name ?? child.call.title ?? 'Agent'
        const state = update.state?.state ?? update.state
        if (kind === 'subagent_finished' || ['idle', 'completed', 'failed', 'cancelled'].includes(state)) {
          child.call.status = state === 'failed' ? 'failed' : 'completed'
          if (!child.call.rawOutput) child.call.rawOutput = update.result ?? update.summary ?? state
        }
        break
      }
      case 'notice':
        if (update.message) textItem('assistant', time, 'text', String(update.message))
        break
      case 'plan_update':
        if (update.plan?.type === 'markdown') {
          const current = turn ?? open(time)
          current.items.push({ kind: 'assistant', time, plan: true, blocks: [{ type: 'text', text: update.plan.content }] })
        }
        break
      case 'user_message':
      case 'user_message_chunk':
      case 'agent_message':
      case 'agent_message_chunk':
      case 'agent_thought':
      case 'agent_thought_chunk': {
        const user = kind.startsWith('user_')
        if (user && !entry.replay && turn?.requestId !== undefined) break
        const role = user ? 'user' : 'assistant'
        const key = update.messageId && kind.replace(/_chunk$/, '') + ':' + update.messageId
        let item = key && messages.get(key)
        const current = turn ?? open(time)
        if (!item) {
          const previous = current.items.at(-1)
          item = !key && previous?.kind === role && !previous.plan ? previous : { kind: role, time, position, blocks: [] }
          if (item !== previous) current.items.push(item)
          if (key) messages.set(key, item)
        }
        if (!kind.endsWith('_chunk')) item.blocks = []
        item.model = update._meta?.['_claude/model'] ?? update._meta?.modelId ?? item.model
        for (const block of blocks()) {
          if (block.type === 'text') appendChunk(item.blocks, kind.startsWith('agent_thought') ? 'reasoning' : 'text', block.text)
          else item.blocks.push(block)
        }
        break
      }
      case 'compaction_update':
      case 'auto_compact_started':
      case 'auto_compact_completed': {
        const current = turn ?? open(time)
        current.items.push({ kind: 'compact', time, start: kind === 'auto_compact_started' || update.status === 'started' })
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const current = turn ?? open(time)
        const existing = current.tools.get(update.toolCallId)
        if (existing) {
          const meta = { ...existing.call._meta, ...update._meta }
          Object.assign(existing.call, update, { _meta: meta })
          existing.updatedAt = time
        } else {
          const item = { kind: 'tool', time, updatedAt: time, call: { ...update } }
          current.items.push(item)
          current.tools.set(update.toolCallId, item)
        }
        break
      }
    }
  }
  if (status === 'idle') finish(log.at(-1)?.time, { kind: 'completed' })

  const entries = []
  function emit(type, time, data, surfaceOp) {
    entries.push({ type: 'event', event: { type, time, data, seq: entries.length + 1, ...(surfaceOp && { surfaceOp }) } })
  }
  for (let index = 0; index < turns.length; index++) {
    const { time, items, requestId, end } = turns[index]
    const turn = index + 1
    let step = 1
    let usedStep = false
    emit('turn/start', time, { turn, codexTurnId: String(turn) })
    emit('step/start', time, { turn, step })
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      const id = `acp:${turn}:${index}`
      if (item.kind === 'user') {
        if (!item.blocks.length) continue
        const rpcId = item.rpcId ?? requestId
        const message = { id, role: 'user', content: item.blocks, source: { kind: 'user', acpPosition: item.position, ...(rpcId && { rpcId }) } }
        if (item.steer) {
          emit('agent/inbox/spliced', item.time, { target: 'next-step', start: 0, inserted: [message] })
          emit('agent/inbox/spliced', item.time, { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
        }
        emit('user/message', item.time, message, 'append')
      } else if (item.kind === 'compact') {
        emit(item.start ? 'compaction/start' : 'compaction/end', item.time, { turn, step, compactionId: 'acp:' + turn })
      } else if (item.kind === 'assistant') {
        if (!item.blocks.length) continue
        if (cwd) for (const block of item.blocks) {
          if (block.type === 'text' && block.text.includes(']')) block.text = projectFileLinks(block.text, cwd)
        }
        if (usedStep) {
          emit('step/end', item.time, { turn, step })
          emit('step/start', item.time, { turn, step: ++step })
        }
        emit('assistant/message', item.time, { turn, step, stream: [],
          ...(item.plan && { acpPlan: item.blocks[0].text }),
          message: { id, role: 'assistant', content: item.blocks, source: { kind: 'model', provider, model: item.model ?? '' } },
        }, 'append')
        usedStep = true
      } else {
        const { call } = item
        const callId = `acp:${turn}:${call.toolCallId}`
        const changes = acpChanges(call.content, cwd)
        const diffs = changes.flatMap(change => change.diffs)
        const meta = changes.length ? { codexFileChanges: changes, ...(diffs.length && { diffs }) } : undefined
        const name = changes.length ? 'edit' : call.title ?? call.name ?? call.toolCallId
        const args = call.rawInput ?? (call.locations ? { locations: call.locations } : {})
        emit('tool/call', item.time, { turn, step, callId, name, arguments: JSON.stringify(args) })
        if (['completed', 'failed', 'cancelled'].includes(call.status)) {
          const content = [{ type: 'text', text: toolOutput(call, terminals) }]
          emit('tool/result', item.updatedAt, { turn, step, ...(meta && { meta }), message: {
            id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content, isError: call.status !== 'completed',
          } }, 'append')
        }
        usedStep = true
      }
    }
    if (end) {
      emit('step/end', end.time, { turn, step })
      emit('turn/end', end.time, { turn, reason: end.reason })
    }
  }
  return entries
}
