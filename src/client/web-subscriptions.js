import { EventSourceParserStream } from 'eventsource-parser/stream'
import { subscriptionDescriptor, subscriptionNamespace } from '../shared/web-subscriptions.js'

/** 复用 DSH 已认证的 WebSocket。渲染器拉取时才向 Host 要下一块。 */
export async function openSubscription(connect, kind, query, signal) {
  const local = new AbortController()
  const lifetime = AbortSignal.any([signal, local.signal])
  const stream = connect(kind, query, lifetime)
  const reader = stream[Symbol.asyncIterator]()
  function dispose() {
    local.abort()
    stream.dispose()
    void reader.return?.().catch(() => {})
  }
  try {
    const ready = await reader.next()
    lifetime.throwIfAborted()
    if (ready.done || ready.value !== '') throw new Error('实时订阅未确认打开。')
  } catch (error) {
    dispose()
    throw error
  }
  const body = new ReadableStream({
    async pull(controller) {
      try {
        lifetime.throwIfAborted()
        stream.send(true)
        const chunk = await reader.next()
        if (chunk.done) controller.close()
        else controller.enqueue(Uint8Array.from(atob(chunk.value), character => character.charCodeAt(0)))
      } catch (error) {
        controller.error(error)
        dispose()
      }
    },
    cancel: dispose,
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

/** 订阅方法随插件卸载，由 DSH 管理物理连接和每个逻辑流。 */
export async function installClientSubscriptions(ctx) {
  await ctx.remote.$mount({ package: 'dsh-for-codex-web-subscriptions', descriptors: [subscriptionDescriptor] })
  const remote = ctx.get(`remote.${subscriptionNamespace}`)
  return (kind, params, signal) => openSubscription(remote.open.bind(remote), kind, params.toString(), signal)
}

/** 快照和目录通知在重连时重新读取当前状态。 */
export function watchSubscription(open, kind, query, signal, receive, disconnected) {
  let retry
  async function connect() {
    if (signal.aborted) return
    const attempt = new AbortController()
    const active = AbortSignal.any([signal, attempt.signal])
    try {
      const response = await open(kind, query, active)
      const frames = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
      for await (const { event, data } of frames) {
        active.throwIfAborted()
        await receive(data, event)
      }
      if (!signal.aborted) disconnected?.(new Error('实时订阅已断开。'))
    } catch (error) {
      if (!signal.aborted) disconnected?.(error)
    } finally {
      attempt.abort()
    }
    if (!signal.aborted) retry = setTimeout(connect, 3_000)
  }
  signal.addEventListener('abort', () => clearTimeout(retry), { once: true })
  void connect()
}
