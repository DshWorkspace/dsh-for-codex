import { waitForRead } from '../../../shared/wait-for-read.js'
import { AcpHostError } from '../errors.mjs'
import { readOpenCodeHistory } from './history.mjs'
import { attachOpenCode } from './live.mjs'
import { openCodeClient } from './service.mjs'
import { changeOpenCodeSession, openCodeInfo, openCodePage } from './sessions.mjs'

const capabilities = {
  opencode: true, loadSession: true, steering: true,
  sessionCapabilities: { list: {}, resume: {}, close: {}, title: {}, archive: {}, delete: {}, fork: {}, rewind: {} },
  promptCapabilities: { image: true, embeddedContext: true },
}
const directoryEvents = new Set(['session.created', 'session.forked', 'session.deleted', 'session.renamed',
  'session.archived', 'session.unarchived', 'session.moved', 'session.viewed', 'session.model.selected',
  'session.inbox.enqueued', 'session.idle', 'session.revert.committed'])
const optionEvents = new Set(['model.updated', 'provider.updated', 'agent.updated', 'command.updated', 'skill.updated', 'config.updated'])
const offline = () => new AcpHostError('OpenCode 共享服务连接已断开，请核对服务状态。', 503)

/** 一个来源共享一个官方客户端和事件流。断开时交回现有重连机制，下一次附着从原生快照恢复。 */
export function openCodeTransport(config, owner, directoryChanged) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const close = reason => lifetime.abort(reason)
  const sessions = new Map()
  let client

  function dispatch(event) {
    const { type, data, location } = event
    if (optionEvents.has(type)) {
      for (const live of sessions.values()) {
        if (!location || live.cwd === location.directory) live.receive(event)
      }
      return
    }
    const id = data?.sessionID ?? data?.form?.sessionID
    if (!id) return
    sessions.get(id)?.receive(event)
    if (directoryEvents.has(type) || type.startsWith('session.execution.')) directoryChanged(id)
  }

  async function initialize() {
    client = await openCodeClient(config, signal)
    const connected = Promise.withResolvers()
    let online = false
    async function watch() {
      try {
        for await (const event of client.event.subscribe({ signal })) {
          if (signal.aborted) return
          // 先等订阅真正建立，再允许读清单与历史。SSE 本身不重放断线期间的变更。
          if (event.type === 'server.connected') {
            online = true
            connected.resolve()
          } else dispatch(event)
        }
      } catch {
        // 客户端异常可能包含连接参数，不向浏览器或日志转发。
      } finally {
        if (!signal.aborted) {
          const error = offline()
          connected.reject(error)
          close(error)
          if (online) directoryChanged()
        }
      }
    }
    void watch()
    await waitForRead(connected.promise, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    return capabilities
  }
  const ready = initialize().catch(error => {
    const reason = error instanceof AcpHostError ? error : offline()
    close(reason)
    throw reason
  })

  async function create({ cwd }, defaults) {
    // 冷启动时插件目录可能尚未发布。随新会话提交明确的选择，避免第一条消息使用其他模型。
    const location = { directory: cwd }
    const agent = typeof defaults?.mode === 'string' ? defaults.mode : undefined
    const variant = typeof defaults?.variant === 'string' ? defaults.variant : undefined
    const selected = typeof defaults?.model === 'string' && /^([^/]+)\/(.+)$/u.exec(defaults.model)
    let model
    if (selected) model = { providerID: selected[1], id: selected[2], variant }
    else if (variant) {
      const { data } = await client.model.default({ location })
      if (data) model = { providerID: data.providerID, id: data.id, variant }
    }
    const info = await client.session.create({ location, agent, model })
    return { sessionId: info.id, cwd: info.location.directory }
  }

  async function read(info, stop, submitted) {
    await openCodeInfo(client, info, stop)
    return readOpenCodeHistory(client, info.sessionId, stop, submitted)
  }

  async function attach(record) {
    const { sessionId } = record.info
    sessions.get(sessionId)?.close()
    // 注册在所有异步读取之前。快照返回后仅补入还没有被该次读取覆盖的事件。
    const live = attachOpenCode(record, client, signal)
    sessions.set(sessionId, live)
    live.signal.addEventListener('abort', () => {
      if (sessions.get(sessionId) === live) sessions.delete(sessionId)
    }, { once: true })
    try {
      return await live.open()
    } catch (error) {
      live.close()
      throw error
    }
  }

  async function request(method, params, { cancellationSignal = signal } = {}) {
    await ready
    cancellationSignal.throwIfAborted()
    if (method === 'session/list') return openCodePage(client, params, cancellationSignal)
    if (method === 'session/close') return sessions.get(params.sessionId)?.close()
    return changeOpenCodeSession(client, method, params, cancellationSignal)
  }
  return { ready, signal, close, create, attach, read, agent: { request }, mcpServers: () => [] }
}
