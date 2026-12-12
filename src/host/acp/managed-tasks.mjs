import { methods } from '@agentclientprotocol/sdk'
import { extensionRequest, grokRequest } from './extensions.mjs'
import { AcpHostError } from './transport.mjs'

function unavailable() {
  throw new AcpHostError('任务已结束或不属于当前会话。请刷新后重试。', 409)
}

function grokTask(task) {
  return {
    kind: 'task', id: task.task_id ?? task.taskId, cwd: task.cwd,
    command: task.display_command || task.displayCommand || task.description || task.command, canStop: true,
  }
}

// 日志替换时旧索引自动释放。订阅与管理操作共用同一份任务状态。
const taskIndexes = new WeakMap()

/** 只投影结构化事件。Claude v2 的 background 和 Grok 的任务快照都代表当时的完整列表。 */
export function liveTasks(capabilities, log) {
  let state = taskIndexes.get(log)
  if (!state || state.capabilities !== capabilities || state.last !== log[state.length - 1]) {
    state = { capabilities, tasks: new Map(), entries: new Map(), background: [], length: 0 }
    taskIndexes.set(log, state)
  }
  const { tasks, entries } = state
  for (let i = state.length; i < log.length; i++) {
    const { update, replay } = log[i]
    if (!update || update.childSessionId || replay) continue
    const { sessionUpdate, asyncTaskId, terminalId, toolCallId, subagentSessionId } = update
    if (capabilities.grok) {
      if (sessionUpdate === 'background_tasks') {
        tasks.clear()
        for (const task of update.tasks ?? []) {
          const row = grokTask(task)
          if (task.status === 'running') tasks.set(row.id, row)
          else tasks.delete(row.id)
        }
      } else if (sessionUpdate === 'task_backgrounded') {
        const row = grokTask(update)
        if (row.id) tasks.set(row.id, row)
      } else if (sessionUpdate === 'task_completed') tasks.delete(update.task_snapshot?.task_id ?? update.task_id ?? update.taskId)
      continue
    }

    if (capabilities.air?.includes('asyncTasks') && asyncTaskId) {
      if (sessionUpdate === 'async_task_spawned') {
        tasks.set(asyncTaskId, { kind: 'async', id: asyncTaskId,
          command: update.description || update.name, canStop: update.canStop === true })
      } else if (sessionUpdate === 'async_task_state_update' && !['running', 'paused'].includes(update.state)) {
        tasks.delete(asyncTaskId)
      } else if (tasks.has(asyncTaskId) && (update.summary || update.description)) {
        tasks.get(asyncTaskId).command = update.summary || update.description
      }
    }
    if (subagentSessionId && capabilities.air?.includes('nativeSubagentSessions')) {
      const key = 'child:' + subagentSessionId
      if (sessionUpdate === 'subagent_spawned') tasks.set(key, { kind: 'child', id: subagentSessionId,
        command: update.task || update.name, canStop: Boolean(update.capabilities?.cancel) })
      if (sessionUpdate === 'subagent_state_update') tasks.delete(key)
    }
    if (capabilities.v2 || sessionUpdate === 'subagent_update') {
      if (sessionUpdate === 'state_update' && Array.isArray(update.background)) state.background = update.background
      const key = sessionUpdate === 'terminal_update' ? 'terminal:' + terminalId
        : ['tool_call', 'tool_call_update'].includes(sessionUpdate) ? 'tool_call:' + toolCallId
          : sessionUpdate === 'subagent_update' ? 'subagent:' + update.sessionId : null
      if (!key) continue
      const item = entries.get(key) ?? {}
      item.command = update.title ?? update.name ?? update.command ?? item.command
      if (Object.hasOwn(update, 'capabilities')) item.canStop = Boolean(update.capabilities?.cancel)
      entries.set(key, item)
      if (sessionUpdate === 'subagent_update') {
        if (['idle', 'completed', 'failed', 'cancelled'].includes(update.state?.state ?? update.state)) tasks.delete(key)
        else tasks.set(key, { kind: 'child', id: update.sessionId, ...item })
      }
    }
  }
  state.length = log.length
  state.last = log.at(-1)
  const visible = new Map(tasks)
  for (const item of state.background) {
    const { type, terminalId, toolCallId } = item
    if (!['terminal', 'tool_call'].includes(type)) continue
    const id = type === 'terminal' ? terminalId : toolCallId
    const key = type + ':' + id
    if (id) visible.set(key, { kind: type, id, ...entries.get(key) })
  }
  return [...visible.values()].map(item => ({ ...item, canStop: item.canStop === true }))
}

async function stopAnnounced(record, input, signal) {
  const { transport, info: { sessionId }, capabilities } = record
  const row = liveTasks(capabilities, record.snapshot.log)
    .find(item => item.id === input.id && item.kind === input.kind && item.canStop)
  if (!row) unavailable()
  if (row.kind === 'async') {
    const result = await extensionRequest(transport, '_session/async_task/stop', { sessionId, asyncTaskId: row.id }, signal)
    if (!result?.stopped) unavailable()
  } else if (row.kind === 'child') {
    signal?.throwIfAborted()
    await transport.agent.notify(methods.agent.session.cancel, { sessionId: row.id })
  } else if (row.kind === 'terminal') {
    await extensionRequest(transport, 'terminal/cancel', { sessionId, terminalId: row.id }, signal)
  } else if (row.kind === 'tool_call') {
    await extensionRequest(transport, 'tool_call/cancel', { sessionId, toolCallId: row.id }, signal)
  } else unavailable()
  return { accepted: true }
}

async function scopedTasks(request, sessionId) {
  const { tasks } = await request('task/list', { sessionId })
  return tasks.filter(item => {
    const owner = item.owner_session_id ?? item.ownerSessionId
    return (!owner || owner === sessionId) && !item.completed && (item.is_backgrounded ?? item.isBackgrounded) !== false
  }).map(grokTask)
}

async function scopedTerminals(request, sessionId) {
  // terminal/list 是整个连接的清单，kill 会优先按全局 PTY ID 路由。不能只靠传入 sessionId 限制访问。
  const { terminals } = await request('terminal/list', {})
  return terminals.filter(item => (item.sessionId ?? item.session_id) === sessionId && item.status !== 'exited')
    .map(item => ({ kind: 'terminal', id: item.terminalId ?? item.id, command: item.name || item.command,
      cwd: item.cwd, canStop: true, canRead: !item.interactive }))
}

async function children(request, sessionId, log) {
  const { subagents } = await request('subagent/list_running', { sessionId })
  return subagents.filter(child => child.parentSessionId === sessionId).map(child => {
    // agentAddress 只在实时 spawn 通知中出现，不能用子会话 ID 替代，也不能让网页指定投递地址。
    const spawn = log.findLast(({ update, replay }) => !replay && update?.sessionUpdate === 'subagent_spawned'
      && (update.subagent_id ?? update.subagentId) === child.subagentId
      && (update.parent_session_id ?? update.parentSessionId) === sessionId)?.update
    const address = spawn?.agentAddress ?? spawn?.agent_address
    return { kind: 'child', id: child.subagentId, command: child.description || child.subagentType,
      canStop: true, canRead: true, canSend: Boolean(address), address }
  })
}

/** 原生查询与写入都按会话重新核对归属。部分查询不可用时保留同一面板中其他能读取的内容。 */
export async function manageTasks(record, input, signal) {
  const { transport, info: { sessionId }, capabilities } = record
  const { operation, id, kind } = input
  if (!capabilities.grok) {
    if (operation === 'stop') return stopAnnounced(record, input, signal)
    unavailable()
  }
  const request = (method, params) => grokRequest(transport, method, params, signal)
  const readChildren = () => children(request, sessionId, record.snapshot.log)
  if (operation === 'tasks') {
    const results = await Promise.allSettled([scopedTasks(request, sessionId), scopedTerminals(request, sessionId), readChildren()])
    signal?.throwIfAborted()
    if (results.every(result => result.status === 'rejected')) throw results[0].reason
    return { tasks: results.flatMap(result => result.value ?? []).filter(row => row.id)
      .map(({ address, ...row }) => row), partial: results.some(result => result.status === 'rejected') }
  }
  if (!id || typeof id !== 'string') unavailable()
  if (kind === 'task' && operation === 'stop') {
    if (!(await scopedTasks(request, sessionId)).some(item => item.id === id)) unavailable()
    const result = await request('task/kill', { sessionId, taskId: id })
    if (String(result.outcome).toLowerCase() !== 'killed') unavailable()
  } else if (kind === 'terminal') {
    const terminal = (await scopedTerminals(request, sessionId)).find(item => item.id === id)
    if (!terminal) unavailable()
    if (operation === 'inspect' && terminal.canRead) {
      const { output, truncated } = await request('terminal/output', { sessionId, terminalId: id })
      return { output, truncated }
    }
    if (operation !== 'stop') unavailable()
    const result = await request('terminal/kill', { sessionId, terminalId: id })
    if (result.outcome !== 'killed') unavailable()
  } else if (kind === 'child') {
    const child = (await readChildren()).find(item => item.id === id)
    if (!child) unavailable()
    if (operation === 'inspect') {
      const { snapshot } = await request('subagent/get', { subagentId: id, block: false })
      if (snapshot?.parentSessionId !== sessionId) unavailable()
      const { status, output, toolsUsed, tokensUsed, turnCount, toolCallCount } = snapshot
      return { status, output, toolsUsed, tokensUsed, turnCount, toolCallCount }
    }
    if (operation === 'message' && child.address && typeof input.text === 'string' && input.text.trim()) {
      const result = await request('subagent/message', { sessionId, agentAddress: child.address,
        queue: input.queue === true, content: [{ type: 'text', text: input.text }] })
      if (result.kind !== 'accepted') throw new AcpHostError('无法确认子 Agent 收到消息，请先检查会话。', 409)
    } else if (operation === 'stop') {
      const result = await request('subagent/cancel', { subagentId: id })
      if (!result.cancelled) unavailable()
    } else unavailable()
  } else unavailable()
  return { accepted: true }
}
