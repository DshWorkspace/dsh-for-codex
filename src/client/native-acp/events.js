import { acpChanges, contentBlocks, observeTerminal } from './content.js'
import { parseAcpTool, projectAcpTool } from './tools.js'
import { projectFileLinks } from '../native-chat/file-links.js'
import { createTurnEmitter } from '../native-chat/conversation-events.js'
import { questionMarkdown } from '../native-chat/questions.js'
import { acpHistoryTurns, acpTurnEnded } from '../../shared/acp-history.js'

function appendChunk(blocks, type, text) {
  const last = blocks.at(-1)
  if (last?.type === type) last.text += text
  else blocks.push({ type, text })
}

function reasonOf({ stopReason, error, errorCode }) {
  if (stopReason === 'error' && !error) error = 'Agent 未能完成此轮任务。'
  if (error) return { kind: 'error', error: { code: errorCode ?? 'UNKNOWN', message: error.message ?? String(error) } }
  if (stopReason === 'cancelled') return { kind: 'aborted', reason: { kind: 'legacy' } }
  if (stopReason === 'refusal') return { kind: 'blocked' }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'completed' }
}

/** 把 Agent 重放及在线更新交给同一原生 DSH 对话投影，按请求 ID 合并网页输入与 Agent 回显。 */
export function projectAcpEvents(log, status, provider, attachments = new Map(), cwd, capabilities) {
  return createAcpEventProjector(provider, cwd, capabilities)(log, 0, status, attachments, acpHistoryTurns(log, capabilities))
}

/** 只转换新增日志。已发布的事件不可变，重投影从仍在变化的最早轮次开始。 */
export function createAcpEventProjector(provider, cwd, capabilities) {
  const sent = new Set()
  let entries = []
  let nextInput = 0
  const terminals = new Map()
  const messages = new Map()
  const children = new Map()
  const backgroundTools = new Map()
  const turns = []
  let turn
  function open(time, requestId, historyTurn) {
    // 展示窗口也能包含没有输入的通知。统计只关联共享索引确认的原生轮次。
    const id = historyTurn ? String(historyTurn.index + 1) : 'unindexed:' + turns.length
    turn = { time, requestId, id, items: [], tools: new Map() }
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
  function emit(type, time, data, surfaceOp) {
    entries.push({ type: 'event', event: { type, time, data, seq: entries.length + 1, ...(surfaceOp && { surfaceOp }) } })
  }

  return (log, from, status, attachments, history) => {
    let dirty = turn ? turns.length - 1 : turns.length
    for (let i = from; i < log.length; i++) if (log[i].kind === 'steer') sent.add(log[i].requestId)
    for (let position = from; position < log.length; position++) {
      const entry = log[position]
      const { time, update } = entry
      const blocks = () => contentBlocks(entry, 'acp:' + position, attachments)
      if (history[nextInput]?.start === position) {
        const indexed = history[nextInput++]
        // 没有显式结束事件的历史沿用该轮最后一条记录的时间，不能把等待用户输入的时间算进去。
        const previous = log[position - 1]
        finish(previous?.replay ? previous.time : time, { kind: 'completed' })
        messages.clear()
        open(time, entry.kind === 'prompt' ? entry.requestId : undefined, indexed)
      }
      if (entry.kind === 'prompt' || entry.kind === 'steer') {
        const current = turn ?? open(time)
        current.items.push({ kind: 'user', time, position, blocks: blocks(), rpcId: entry.requestId, steer: entry.kind === 'steer' })
        continue
      }
      if (entry.kind === 'agyTask') {
        const tool = turn?.tools.get(entry.toolCallId)
        if (tool) tool.task = entry.task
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
          dirty = Math.min(dirty, child.turnIndex)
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
          if (entry.replay && acpTurnEnded(entry)) finish(time, reasonOf({ stopReason: update.stopReason ?? update.stop_reason, error: update.error, errorCode: update.errorCode }))
          break
        case 'terminal_update':
        case 'terminal_output_chunk': {
          const terminal = observeTerminal(terminals, update)
          if (terminal?.turnIndex != null) dirty = Math.min(dirty, terminal.turnIndex)
          break
        }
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
            child.turnIndex = turns.length - 1
            current.items.push(child)
          }
          dirty = Math.min(dirty, child.turnIndex)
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
          // 没有 messageId 的推理和答复共用一个节点。用第一段正文关联 agy 的模型响应。
          if (capabilities?.antigravity && kind.startsWith('agent_message') && !item.hasAnswer) {
            item.position = position
            item.hasAnswer = true
          }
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
          // 后台命令的结束通知可以跨过下一次输入。更新原工具，不能在当前轮创建第二条调用。
          const id = update.toolCallId
          let item = current.tools.get(id)
          if (!item && kind === 'tool_call_update') item = backgroundTools.get(id)
          if (item) {
            dirty = Math.min(dirty, item.turnIndex)
            const meta = { ...item.call._meta, ...update._meta }
            Object.assign(item.call, update, { _meta: meta })
            item.updatedAt = time
          } else {
            item = { kind: 'tool', turnIndex: turns.length - 1, time, updatedAt: time, call: { ...update },
              timed: !entry.replay && kind === 'tool_call' }
            current.items.push(item)
            current.tools.set(id, item)
          }
          if (entry.questions) {
            item.questions = entry.questions
            item.readOnly = entry.replay
          }
          if (entry.answers) item.answers = entry.answers
          // 按工具更新解析一次，避免后续每个文字分片都重新处理整段文件和命令输出。
          item.card = parseAcpTool(item.call, cwd, entry.replay, capabilities)
          // 终端分片和退出通知可能先于工具绑定，也可能跨轮到达。保留最早引用它的轮次。
          const terminalId = item.call.content?.find(part => part.type === 'terminal')?.terminalId
          if (terminalId) {
            const terminal = terminals.get(terminalId) ?? {}
            terminal.turnIndex = Math.min(terminal.turnIndex ?? item.turnIndex, item.turnIndex)
            terminals.set(terminalId, terminal)
            item.terminal = terminal
          } else item.terminal = undefined
          if (item.call.status === 'in_progress' && item.call.rawInput?.run_in_background && item.call.rawOutput) {
            backgroundTools.set(id, item)
          } else backgroundTools.delete(id)
          if (entry.kind === 'shell') finish(time, { kind: 'completed' })
          break
        }
      }
    }

    const first = turns[dirty]?.firstEvent ?? entries.length
    entries = entries.slice(0, first)
    for (let index = dirty; index < turns.length; index++) {
      const { time, items, requestId } = turns[index]
      turns[index].firstEvent = entries.length
      const end = turns[index].end ?? (status === 'idle' && index === turns.length - 1
        ? { time: log.at(-1)?.time, reason: { kind: 'completed' } } : undefined)
      const turn = index + 1
      const row = createTurnEmitter(emit, turn)
      let usedStep = false
      row.start(time, turns[index].id)
      row.nextStep(time)
      for (let index = 0; index < items.length; index++) {
        const item = items[index]
        const id = `acp:${turn}:${index}`
        // 终端等候作答时没有网页交互。就地展示题面，原工具回执到达后由问答记录接替。
        const waiting = item.readOnly && ['pending', 'in_progress'].includes(item.call.status)
        if (item.kind === 'user') {
          if (!item.blocks.length) continue
          const rpcId = item.rpcId ?? requestId
          const message = { id, role: 'user', content: item.blocks.map(block => ({ ...block })), source: { kind: 'user', acpPosition: item.position, ...(rpcId && { rpcId }) } }
          row.user(item.time, message, item.steer)
        } else if (item.kind === 'compact') {
          row.compact(item.time, 'acp:' + turn, item.start)
        } else if (item.kind === 'assistant' || waiting) {
          const content = waiting ? [{ type: 'text', text: questionMarkdown(item.questions.map(q =>
            ({ title: q.question, options: q.options.map(option => option.label) }))) }] : item.blocks.map(block => ({ ...block }))
          if (!content.length) continue
          if (!waiting && cwd) for (const block of content) {
            if (block.type === 'text' && block.text.includes(']')) block.text = projectFileLinks(block.text, cwd)
          }
          if (usedStep) row.nextStep(item.time)
          row.assistant(item.time, id, content, { kind: 'model', provider, model: item.model ?? '' }, {
            ...(item.hasAnswer && { acpPosition: item.position }),
            ...(item.plan && { acpPlan: item.blocks[0].text }),
          })
          usedStep = true
        } else {
          const { call } = item
          const callId = `acp:${turn}:${call.toolCallId}`
          // 只有已配对的成功回执才能打开「查看回答」。失败和残缺回执仍可检查原始输入输出。
          const answers = call.status === 'completed' ? item.answers : undefined
          const question = item.questions && (answers || ['pending', 'in_progress'].includes(call.status))
            ? { toolCallId: call.toolCallId, questions: item.questions, answers } : undefined
          const terminal = ['completed', 'failed', 'cancelled'].includes(call.status)
          const task = !terminal && item.task
          // DSH 的后台命令在启动时返回任务回执。缺少回执会被下一步视为中断。
          const launched = backgroundTools.get(call.toolCallId) === item
          const card = projectAcpTool(item, launched, task, question)
          const result = (launched || terminal || task) && { id, time: item.updatedAt,
            ...(item.timed && item.updatedAt > item.time && { acpCompletedAtMs: item.updatedAt }) }
          row.tool(item.time, callId, card, result, question && { acpQuestion: question })
          usedStep = true
        }
      }
      if (end) row.end(end.time, end.reason)
    }
    return entries
  }
}
