import { acpChanges, contentBlocks, observeTerminal } from './content.js'
import { parseAcpTool, projectAcpTool } from './tools.js'
import { projectFileLinks } from '../native-chat/file-links.js'
import { createTurnEmitter } from '../native-chat/conversation-events.js'
import { agentRelay } from '../native-chat/subagent-activity.js'
import { questionMarkdown } from '../native-chat/questions.js'
import { acpStandaloneItem, acpSubagentId, appendAcpText, collectAcpSteers,
  mergeAcpMessage, mergeAcpTool } from '../../shared/acp-messages.js'
import { acpHistoryTurns, acpTurnEnded } from '../../shared/acp-history.js'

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

/** 只转换新增日志。活动轮次从变化的首项续写，跨轮更新从所属轮次开始重建。 */
export function createAcpEventProjector(provider, cwd, capabilities) {
  const sent = new Set()
  let entries = []
  let nextInput = 0
  const terminals = new Map()
  const messages = new Map()
  const children = new Map()
  const backgroundTools = new Map()
  const turns = []
  const checkpoints = new Map()
  let linked
  let tail
  let turn

  function assistantBlock(block) {
    if (linked?.block !== block) linked = undefined
    if (!cwd || block.type !== 'text') return { ...block }
    const { text } = block
    const bracket = text.lastIndexOf(']')
    if (bracket < 0) return { ...block }
    // 分片只会追加到同一个块，完整消息会换块。空行隔开的新段落在出现右方括号前
    // 不会引入链接或引用定义，已有段落的目标可以复用。其余情况仍交给 Markdown 解析器。
    if (linked?.block === block && bracket < linked.boundary) {
      return { ...block, text: linked.text + text.slice(linked.boundary) }
    }
    const projected = projectFileLinks(text, cwd)
    if (text.includes('\n\n', bracket)) linked = { block, boundary: text.length, text: projected }
    return { ...block, text: projected }
  }

  function open(time, requestId, historyTurn) {
    // 展示窗口也能包含没有输入的通知。统计只关联共享索引确认的原生轮次。
    const id = historyTurn ? String(historyTurn.index + 1) : 'unindexed:' + turns.length
    turn = { time, requestId, id, items: [], tools: new Map() }
    turns.push(turn)
    return turn
  }
  function finish(time, reason, interruptReason) {
    if (!turn) return
    turn.end = { time, reason, interruptReason }
    turn = undefined
  }
  function emit(type, time, data, surfaceOp) {
    entries.push({ type: 'event', event: { type, time, data, seq: entries.length + 1, ...(surfaceOp && { surfaceOp }) } })
  }

  return (log, from, status, attachments, history) => {
    const previousTurn = turn
    let resume = tail
    let dirty = turn ? turns.length - 1 : turns.length
    function changedItem(item) {
      if (item.turnIndex < dirty) {
        dirty = item.turnIndex
        resume = undefined
      }
      const before = checkpoints.get(item)
      if (before && before.index < resume?.index) resume = before
    }
    function textItem(kind, time, type, text) {
      const items = (turn ?? open(time)).items
      if (items.at(-1)?.kind !== kind) items.push({ kind, time, blocks: [] })
      changedItem(items.at(-1))
      appendAcpText(items.at(-1).blocks, type, text)
    }
    collectAcpSteers(sent, log, from)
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
        if (tool) {
          changedItem(tool)
          tool.task = entry.task
        }
        continue
      }
      if (entry.kind === 'done') {
        finish(time, reasonOf(entry), entry.interruptReason)
        continue
      }
      if (!update) continue
      const kind = update.sessionUpdate
      if (update.childSessionId) {
        const child = children.get(update.childSessionId)
        if (child && ['agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'tool_call'].includes(kind)) {
          changedItem(child)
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
      const standalone = acpStandaloneItem(entry, position, sent)
      if (standalone) {
        const current = turn ?? open(time)
        current.items.push(standalone)
        continue
      }
      const childId = acpSubagentId(update)
      if (childId) {
        let child = children.get(childId)
        if (!child) {
          child = { kind: 'tool', time, call: { toolCallId: 'subagent:' + childId, rawOutput: '', rawInput: { sessionId: childId } } }
          children.set(childId, child)
          const current = turn ?? open(time)
          child.turnIndex = turns.length - 1
          current.items.push(child)
        }
        changedItem(child)
        child.updatedAt = time
        child.call.title = update.title ?? update.description ?? update.name ?? child.call.title ?? 'Agent'
        const state = update.state?.state ?? update.state
        if (kind === 'subagent_finished' || ['idle', 'completed', 'failed', 'cancelled'].includes(state)) {
          child.call.status = state === 'failed' ? 'failed' : 'completed'
          if (!child.call.rawOutput) child.call.rawOutput = update.result ?? update.summary ?? state
        }
        continue
      }
      switch (kind) {
        case 'turn_completed':
        case 'state_update':
          if (entry.replay && acpTurnEnded(entry)) finish(time, reasonOf({ stopReason: update.stopReason ?? update.stop_reason, error: update.error, errorCode: update.errorCode }))
          break
        case 'terminal_update':
        case 'terminal_output_chunk': {
          const terminal = observeTerminal(terminals, update)
          if (terminal?.firstTool) changedItem(terminal.firstTool)
          break
        }
        case 'notice':
          if (update.message) textItem('assistant', time, 'text', String(update.message))
          break
        case 'user_message':
        case 'user_message_chunk':
        case 'agent_message':
        case 'agent_message_chunk':
        case 'agent_thought':
        case 'agent_thought_chunk': {
          if (kind.startsWith('user_') && !entry.replay && turn?.requestId !== undefined) break
          const item = mergeAcpMessage((turn ?? open(time)).items, messages, entry, position, blocks())
          changedItem(item)
          item.model = update._meta?.['_claude/model'] ?? update._meta?.modelId ?? item.model
          break
        }
        case 'tool_call':
        case 'tool_call_update': {
          const current = turn ?? open(time)
          const item = mergeAcpTool(current.items, current.tools, entry, backgroundTools)
          item.turnIndex ??= turns.length - 1
          item.index ??= current.items.length - 1
          changedItem(item)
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
            const first = terminal.firstTool
            if (!first || item.turnIndex < first.turnIndex || item.turnIndex === first.turnIndex && item.index < first.index) {
              terminal.firstTool = item
            }
            terminals.set(terminalId, terminal)
            item.terminal = terminal
          } else item.terminal = undefined
          if (entry.kind === 'shell') finish(time, { kind: 'completed' })
          break
        }
      }
    }

    // 只保留活动轮次的步号和事件起点。状态推断的轮尾在检查点之后，可以随新分片撤回。
    if (previousTurn !== turn) {
      checkpoints.clear()
      linked = undefined
    }
    tail = undefined
    const first = resume?.offset ?? turns[dirty]?.firstEvent ?? entries.length
    entries = entries.slice(0, first)
    for (let index = dirty; index < turns.length; index++) {
      const { time, items, requestId } = turns[index]
      const cursor = index === dirty ? resume : undefined
      if (!cursor) turns[index].firstEvent = entries.length
      const end = turns[index].end ?? (status === 'idle' && index === turns.length - 1
        ? { time: log.at(-1)?.time, reason: { kind: 'completed' } } : undefined)
      const turn = index + 1
      const row = createTurnEmitter(emit, turn, cursor?.step)
      let usedStep = cursor?.usedStep ?? false
      if (!cursor) {
        row.start(time, turns[index].id)
        row.nextStep(time)
      }
      const active = !turns[index].end
      for (let index = cursor?.index ?? 0; index < items.length; index++) {
        const item = items[index]
        if (active) checkpoints.set(item, { index, offset: entries.length, step: row.step, usedStep })
        const id = `acp:${turn}:${index}`
        // 终端等候作答时没有网页交互。就地展示题面，原工具回执到达后由问答记录接替。
        const waiting = item.readOnly && ['pending', 'in_progress'].includes(item.call.status)
        if (item.kind === 'user') {
          if (!item.blocks.length) continue
          const parent = log[item.position]?.agyParentId
          if (parent) {
            row.user(item.time, agentRelay({ id, author: parent, text: item.blocks[0].text }, true), 'next-turn')
            continue
          }
          const rpcId = item.rpcId ?? requestId
          const message = { id, role: 'user', content: item.blocks.map(block => ({ ...block })), source: { kind: 'user', acpPosition: item.position, ...(rpcId && { rpcId }) } }
          const artifacts = log[item.position]?.agyArtifacts
          if (artifacts) message.source.agyArtifacts = artifacts
          row.user(item.time, message, item.steer ? 'next-step' : undefined)
        } else if (item.kind === 'compact') {
          row.compact(item.time, 'acp:' + turn, item.start, item.error)
        } else if (item.kind === 'assistant' || waiting) {
          const content = waiting ? [{ type: 'text', text: questionMarkdown(item.questions.map(q =>
            ({ title: q.question, options: q.options.map(option => option.label) }))) }] : item.blocks.map(assistantBlock)
          if (!content.length) continue
          if (usedStep) row.nextStep(item.time)
          row.assistant(item.time, id, content, { kind: 'model', provider, model: item.model ?? '' }, {
            ...(waiting && active && { acpWaitingQuestion: true }),
            ...(capabilities?.antigravity && item.answerPosition != null && { acpPosition: item.answerPosition }),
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
      if (active) tail = { index: items.length, offset: entries.length, step: row.step, usedStep }
      if (end) row.end(end.time, end.reason, end.interruptReason && { acpInterruptReason: end.interruptReason })
    }
    if (!turn) linked = undefined
    return entries
  }
}
