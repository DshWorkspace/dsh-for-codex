import { isDeepStrictEqual } from 'node:util'
import { isAcpSessionContext } from '../../shared/acp-files.js'

const encoder = new TextEncoder()

// 一轮可包含数百次调用。保留已交付的相同前缀，迟到关联和原地重写从首处差异替换。
function usageChanges(previous, current) {
  const changes = {}
  for (const id of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const old = previous[id] ?? []
    const rows = current[id] ?? []
    let from = 0
    while (from < old.length && from < rows.length && isDeepStrictEqual(old[from], rows[from])) from++
    if (from !== old.length || from !== rows.length) changes[id] = { from, rows: rows.slice(from) }
  }
  return changes
}

// 嵌入的其他会话正文仅发送给 Agent，浏览器保留原消息中的引用链接。
function publicBlock(key, value) {
  return isAcpSessionContext(value) ? { type: 'resource', resource: { uri: value.resource.uri } } : value
}

/** 每个下游单独保存已交付版本。慢读者可跨过中间版本，仍从最后发出的日志位置续读。 */
export function sessionStream(session, signal, stop, incremental, anchors) {
  let dispose
  let flush
  return new Response(new ReadableStream({
    start(controller) {
      if (signal.aborted) {
        controller.close()
        return
      }
      let previous
      let length = 0
      let last
      let anchor
      const generation = session.recoveryGeneration
      flush = change => {
        // 只有已发前缀中的最后一条输入还能补锚点。背压期间新输入的锚点会随日志一起发出。
        if (change && change.index < length) anchor = change
        const reconnect = generation !== session.recoveryGeneration
        if (!reconnect && controller.desiredSize <= 0) return
        if (previous?.revision === session.revision) return
        const { log, ...fields } = session.snapshot
        // Host 只追加日志，读回的增量也保留旧条目对象。回退、重放替换或重新订阅会丢失这个锚点。
        const tail = log[length - 1]
        // 慢读者可能只收到轮首输入，锚点恰好修订了它的最后一项。
        const sameInput = anchor?.index === length - 1 && tail?.kind === 'prompt' && tail.content === last.content
        const append = incremental && previous && (!anchor || anchors) && (!length || tail === last || sameInput)
        let frame
        if (append) {
          frame = { baseRevision: previous.revision, from: length, log: log.slice(length) }
          if (anchor) frame.anchor = anchor
          const removed = []
          for (const key of Object.keys(previous)) if (fields[key] === undefined && previous[key] !== undefined) removed.push(key)
          if (removed.length) frame.removed = removed
          for (const [key, value] of Object.entries(fields)) {
            if (key === 'agyCalls' && previous.agyCalls) {
              if (previous.agyCalls !== value) {
                const changes = usageChanges(previous.agyCalls, value)
                if (Object.keys(changes).length) frame.agyChanges = changes
              }
              continue
            }
            if (!isDeepStrictEqual(previous[key], value)) frame[key] = value
          }
        } else frame = { ...fields, log }
        anchor = undefined
        previous = fields
        length = log.length
        last = log.at(-1)
        // 掉线帧须送达并结束当前流，即使读端尚未取完上个快照。
        controller.enqueue(encoder.encode((append ? 'event: delta\n' : '') + `data: ${JSON.stringify(frame, publicBlock)}\n\n`))
        if (reconnect) close()
      }
      const close = () => { dispose(); controller.close() }
      const unsubscribe = session.subscribe(flush)
      const heartbeat = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode(': heartbeat\n\n'))
      }, 20_000)
      heartbeat.unref()
      dispose = () => {
        unsubscribe()
        stop()
        clearInterval(heartbeat)
        signal.removeEventListener('abort', close)
      }
      signal.addEventListener('abort', close, { once: true })
      flush()
    },
    pull() { flush?.() },
    cancel() { dispose?.() },
  }), { headers: {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
  } })
}

/** Grok 广播和 agy 摘要变化共用目录失效通知。实际成员仍由有权限校验的清单提供。 */
export function watchAcpDirectory(changes, signal) {
  let dispose
  return new Response(new ReadableStream({
    start(controller) {
      let timer
      const send = () => {
        timer = undefined
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode('data: {}\n\n'))
      }
      const notify = () => { timer ??= setTimeout(send, 150) }
      const heartbeat = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode(': heartbeat\n\n'))
      }, 20000)
      heartbeat.unref()
      const close = () => { dispose(); controller.close() }
      dispose = () => {
        clearTimeout(timer)
        clearInterval(heartbeat)
        changes.removeEventListener('directory', notify)
        signal.removeEventListener('abort', close)
      }
      changes.addEventListener('directory', notify)
      signal.addEventListener('abort', close, { once: true })
      send()
    },
    cancel() { dispose?.() },
  }), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
}
