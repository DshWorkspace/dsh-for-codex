import { randomUUID } from 'node:crypto'
import { AcpHostError, publicAcpError } from './transport.mjs'
import { grokRequest } from './extensions.mjs'

/** 只对当前握手支持的内容编码。去掉网页提供的 _meta，防止普通文字触发私有命令。 */
export async function promptBlocks(content, capabilities, files, agentId, sessionId, signal) {
  const accepted = capabilities.promptCapabilities ?? {}
  const blocks = content.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text }
    }
    if (part?.type === 'file') {
      const link = files.resolve(agentId, sessionId, part.receiptId)
      if (!link) throw new AcpHostError('文件回执无效或已失效，请重新添加附件。', 400)
      return link
    }
    const { type, data, mimeType } = part
    if ((type === 'image' || type === 'audio') && accepted[type] && typeof data === 'string'
      && typeof mimeType === 'string' && mimeType.startsWith(type + '/')) return { type, data, mimeType }
    throw new AcpHostError('Agent 不支持该附件格式。', 400)
  })
  return files.references(agentId, sessionId, blocks, capabilities, signal)
}

function promptParams(sessionId, prompt, requestId, caps) {
  const params = { sessionId, prompt }
  if (caps.grok) params._meta = { promptId: requestId }
  if (caps.v2) params.idempotencyKey = requestId
  if (caps.air?.includes('agentFileChangeReport')) {
    params._meta = { jetbrains: { air: { agentFileChangeReportRequest: { version: 1, requestId: randomUUID() } } } }
  }
  return params
}

/** 一个运行轮次可以有多次投递。v2 的请求响应只表示接收，结束来自根会话的 state_update。 */
export async function sendAcpPrompt(record, entry, steer) {
  const { transport, capabilities: caps, info: { sessionId } } = record
  const { content, requestId } = entry
  if (entry.goal) {
    await transport.agent.request('_session/goal', entry.goal)
    return { stopReason: 'end_turn' }
  }
  const params = promptParams(sessionId, content, requestId, caps)
  if (steer && caps.grok) {
    if (content.some(part => !['text', 'image'].includes(part.type))) {
      throw new AcpHostError('Grok 插话只能包含文字或图片。请将文件和会话引用排队发送。', 400)
    }
    // 原生 interject 只读取第一个文本块，图片单独提取。
    const text = content.filter(part => part.type === 'text').map(part => part.text).join('')
    const images = content.filter(part => part.type === 'image')
    await grokRequest(transport, 'interject', {
      sessionId, interjectionId: requestId, text, content: text ? [{ type: 'text', text }, ...images] : images,
    }, transport.signal)
    return
  }
  if (steer && caps.steering && !caps.v2) {
    const result = await transport.agent.request('_session/steering', {
      sessionId, prompt: content, _meta: { steering: { idleBehavior: 'promptRequired' } },
    })
    if (result.outcome === 'promptRequired') throw new AcpHostError('当前轮次已结束，插话未送达。', 409)
    return
  }
  if (steer && !caps.antigravity && !caps.v2) throw new AcpHostError('当前 Agent 未提供运行中插话。', 409)
  const result = await transport.agent.request('session/prompt', params)
  if (caps.v2 && !result?.stopReason) return
  const { stopReason, usage, _meta: meta } = result
  const failure = meta?.jetbrains?.air?.sessionFailure
  return { stopReason, usage: usage ?? meta?.usage ?? meta?.quota?.token_count ?? meta?.quota?.model_usage,
    ...(failure && { error: failure.title || 'Agent 未能完成此轮任务。' }) }
}

/** 在服务内保留尚可编辑的待发项。已经交给 Grok 的条目以其广播为准，禁止在本地再投递一遍。 */
export class AcpQueue {
  waiting = []
  native = []
  paused = false
  get items() { return this.native.concat(this.waiting) }

  observe(entries) {
    this.native = entries.map(({ id, version, text }) => ({
      // DSH 编辑器保存的是开始编辑时的行 ID。把版本放进该身份，使较旧的操作自然过期。
      itemId: JSON.stringify([id, version]), requestId: id, version, content: [{ type: 'text', text: text ?? '' }],
    }))
  }

  async change(record, id, action, prepare) {
    const method = { steer: 'interject', remove: 'remove', edit: 'edit' }[action?.kind]
    if (typeof method !== 'string') throw new AcpHostError('无效的队列操作。', 400)
    const replacement = action.kind === 'edit' && action.content?.map(part => part.text).join('')
    if (method === 'edit' && !replacement?.trim()) throw new AcpHostError('请输入新的消息正文。', 400)
    const item = this.native.find(row => row.itemId === id)
    if (item) {
      return record.transport.agent.notify('_x.ai/queue/' + method, {
        sessionId: record.info.sessionId, id: item.requestId, expectedVersion: item.version, ...(replacement && { newText: replacement }),
      })
    }
    const index = this.waiting.findIndex(row => row.requestId === id)
    if (index < 0) throw new AcpHostError('该待发消息已离开队列。', 409)
    const current = this.waiting[index]
    if (replacement) {
      const previous = current.content
      const blocks = [{ type: 'text', text: replacement }, ...previous.filter(part => part.type !== 'text')]
      const content = await prepare(blocks)
      // 读取被引用的历史期间，另一端可能移除、编辑或投递了此消息。
      const position = this.waiting.indexOf(current)
      if (position < 0) throw new AcpHostError('待发消息已经变化。', 409)
      // 保留已交付版本的值，增量订阅需要区分原输入与编辑后的内容。
      this.waiting[position] = { ...current, content }
      return
    }
    this.waiting.splice(index, 1)
    if (method !== 'interject') return
    if (!record.running) {
      this.waiting.unshift(current)
      this.paused = false
    } else {
      // 先摘下，防止等待插话回执时原轮次恰好结束，又被当作普通消息投递。
      try { await record.steer(current) } catch (error) {
        this.waiting.splice(index, 0, current)
        if (!record.running) this.paused = true
        throw error
      }
    }
  }
}

export function turnFailure(error) {
  return { error: publicAcpError(error).message, ...(error?.data?.reason === 'thread_active_writer' && { rejected: true }) }
}
