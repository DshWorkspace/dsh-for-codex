import { acpScopeIdentity } from '../../shared/acp-files.js'
import { promptBlocks } from './turns.mjs'
import { AcpHostError } from './transport.mjs'

// 排队成功只代表暂存在 Host。等到对应轮次收到 Agent 回应后才能写入计划的投递历史。
function deliveryState({ log, queue, status }, messageId) {
  if (queue?.some(entry => entry.requestId === messageId)) return 'pending'
  const index = log.findIndex(entry => entry.kind === 'prompt' && entry.requestId === messageId
    || ['user_message_chunk', 'user_message'].includes(entry.update?.sessionUpdate) && entry.update._meta?.promptId === messageId)
  if (index === -1) return 'unknown'
  let accepted = false
  for (const entry of log.slice(index + 1)) {
    if (entry.kind === 'done') {
      if (entry.rejected && !accepted) return 'rejected'
      return accepted || !entry.error ? 'done' : 'unknown'
    }
    if (entry.kind === 'prompt') break
    if (['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk', 'tool_call'].includes(entry.update?.sessionUpdate)) accepted = true
  }
  if (accepted) return status === 'running' ? 'running' : 'done'
  return status === 'running' ? 'pending' : 'unknown'
}

/** 共用现有写入队列、重放和去重规则。断线后只查相同标识的回执，绝不重新投递。 */
export function createAcpSchedule({ agent, ownerSignal, files }) {
  async function target(id, signal) {
    const identity = acpScopeIdentity(id)
    if (!identity) throw new AcpHostError('计划目标缺少 ACP 来源。', 400)
    const { agentId, sessionId } = identity
    const source = agent(agentId)
    if (!source.info(sessionId)) await source.list(undefined, signal)
    signal.throwIfAborted()
    const info = source.info(sessionId)
    if (!info || info.archived) throw new AcpHostError('定时任务目标不可用或已归档。', 409)
    const record = source.session(sessionId, info.cwd)
    if (record.created && !record.snapshot.log.some(entry =>
      entry.kind === 'prompt' || ['user_message_chunk', 'user_message'].includes(entry.update?.sessionUpdate))) {
      throw new AcpHostError('空白会话无法接收定时任务。', 400)
    }
    return { source, record, agentId, sessionId }
  }

  const lifetime = signal => AbortSignal.any([ownerSignal, ...(signal ? [signal] : []), AbortSignal.timeout(15_000)])
  async function send(id, text, pending, recover, save, signal) {
    const active = lifetime(signal)
    const { source, record, agentId, sessionId } = await target(id, active)
    const { messageId } = pending
    if (recover) {
      if (deliveryState(record.snapshot, messageId) === 'unknown') await source.history.read(record, active)
    } else {
      await source.history.use(record, active, async () => {
        active.throwIfAborted()
        const input = [{ type: 'text', text }]
        const blocks = await promptBlocks(input, record.capabilities, files, agentId, sessionId, active)
        active.throwIfAborted()
        await save(pending)
        if (active.aborted) {
          await save(undefined)
          active.throwIfAborted()
        }
        await record.prompt(messageId, blocks, 'scheduled', input)
      })
    }
    if (deliveryState(record.snapshot, messageId) === 'pending') {
      // 同一投递事务等待首个 Agent 回应。超时后保留 pending，下一次只读核对。
      let release
      const received = Promise.withResolvers()
      const abort = () => received.reject(active.reason)
      try {
        release = record.subscribe(() => {
          if (deliveryState(record.snapshot, messageId) !== 'pending') received.resolve()
        })
        active.addEventListener('abort', abort, { once: true })
        active.throwIfAborted()
        await received.promise
      } finally {
        release?.()
        active.removeEventListener('abort', abort)
      }
    }
    const state = deliveryState(record.snapshot, messageId)
    if (state === 'rejected') {
      // 明确拒绝表示消息未进入原生会话。清除本次出站标识，后续执行可重新取得合法写入机会。
      await save(undefined)
      throw new AcpHostError('Agent 已拒绝本次定时投递。', 409)
    }
    if (state === 'pending' || state === 'unknown') throw new AcpHostError('Agent 尚未确认这次定时投递。', 409)
    return new Date().toISOString()
  }

  async function outstanding(id, messageId) {
    const { record } = await target(id, lifetime())
    return ['pending', 'running'].includes(deliveryState(record.snapshot, messageId))
  }

  return { send, outstanding, validate: (id, signal) => target(id, lifetime(signal)) }
}
