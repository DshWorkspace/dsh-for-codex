import { EventSourceParserStream } from 'eventsource-parser/stream'
import { base64ToBytes } from '@deepseek-ai/dsh-util-crypto'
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
        else controller.enqueue(base64ToBytes(chunk.value))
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

const idleTimeoutMs = 45_000
const retryDelayMs = 3_000

/** 共享逻辑流的背压、按字节续期与重连。处理完成后才取下一帧，业务游标归各订阅持有。 */
export function watchSubscription(open, kind, query, signal, receive, disconnected, connected) {
  if (signal.aborted) return
  let connection
  let retryTimer

  async function connect() {
    if (signal.aborted) return
    const attempt = new AbortController()
    connection = attempt
    let idleTimer
    let restart = false
    let failure

    function waitForBytes() {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => attempt.abort(), idleTimeoutMs)
    }

    function stopWaiting() {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }

    try {
      waitForBytes()
      const response = await open(kind, query, attempt.signal)
      stopWaiting()
      const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (!response.ok || !response.body || contentType !== 'text/event-stream') throw new Error('无法打开实时订阅。')
      attempt.signal.throwIfAborted()
      if (await connected?.(attempt.signal) === false) throw new Error('无法初始化实时投影。')
      attempt.signal.throwIfAborted()
      const bytes = response.body.pipeThrough(new TransformStream({
        transform(chunk, stream) {
          // 大帧可能跨多个网络块。只在等待网络时按收到的字节续期，投影耗时不计入空闲。
          if (idleTimer !== undefined) waitForBytes()
          stream.enqueue(chunk)
        },
      }), { signal: attempt.signal })
      const frames = bytes.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
      waitForBytes()
      for await (const { event, data, id } of frames) {
        stopWaiting()
        attempt.signal.throwIfAborted()
        if (event === 'watch-restart') {
          restart = true
          break
        }
        if (await receive(data, event, id, attempt.signal) === false) break
        attempt.signal.throwIfAborted()
        waitForBytes()
      }
    } catch (error) {
      failure = error
    } finally {
      stopWaiting()
      attempt.abort()
      connection = undefined
    }

    if (signal.aborted) return
    if (restart) {
      // Host 主动切换历史源时，沿用最后成功应用的游标立即建立观察。
      void connect()
      return
    }
    retryTimer = setTimeout(connect, retryDelayMs)
    // 首次断开可补读 HTTP 历史。让补读跟随观察器，避免上一次连接终止时取消补读。
    await disconnected?.(failure ?? new Error('实时订阅已断开。'))
  }

  signal.addEventListener('abort', () => {
    clearTimeout(retryTimer)
    connection?.abort()
  }, { once: true })
  void connect()
}
