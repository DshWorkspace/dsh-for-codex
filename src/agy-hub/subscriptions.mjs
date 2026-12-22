import { isDeepStrictEqual } from 'node:util'
import { watchSummaryFiles } from '../host/acp/antigravity-directory.mjs'
import { metadataPath, readSidebar } from './summaries.mjs'

/** 同一进程共用一次扫描。每个连接先接收完整结果，拥塞期间只记住需要重发快照。 */
export function subscribeDirectory(paths, signal, warn) {
  const clients = new Set()
  let current, retry, listener, unavailable = false

  function send(client, delta) {
    if (client.blocked || !current) return
    const message = delta ?? JSON.stringify({ snapshot: [...current.values()] }) + '\n'
    if (!client.response.write(message)) {
      client.blocked = true
      client.response.once('drain', () => {
        client.blocked = false
        if (clients.has(client) && client.dirty) {
          client.dirty = false
          send(client)
        }
      })
    }
  }

  function refresh() {
    let next
    try {
      next = readSidebar(paths)
    } catch {
      // 库被替换、尚未建表或暂时占用都不能解释成目录已清空。
      if (!unavailable) warn('暂时无法读取 agy 会话目录，将重试。')
      unavailable = true
      schedule()
      return
    }
    unavailable = false
    const updates = [], deletes = []
    for (const [id, row] of next) if (!isDeepStrictEqual(row, current?.get(id))) updates.push(row)
    if (current) for (const id of current.keys()) if (!next.has(id)) deletes.push(id)
    const initial = !current
    current = next
    if (!initial && !updates.length && !deletes.length) return
    const delta = initial ? undefined : JSON.stringify({ updates, deletes }) + '\n'
    for (const client of clients) {
      if (client.blocked) client.dirty = true
      else send(client, delta)
    }
  }

  function schedule() {
    if (retry || signal.aborted) return
    retry = setTimeout(() => {
      retry = undefined
      if (!listener) listen()
      refresh()
    }, 2000)
    retry.unref()
  }

  function listen() {
    const failed = () => {
      listener.abort()
      listener = undefined
      schedule()
    }
    listener = new AbortController()
    if (!watchSummaryFiles(paths.home, listener.signal, refresh, failed, [metadataPath(paths.home)])) failed()
  }

  listen()
  refresh()
  signal.addEventListener('abort', () => {
    clearTimeout(retry)
    listener?.abort()
    clients.clear()
  }, { once: true })

  return response => {
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
    response.flushHeaders()
    const client = { response }
    clients.add(client)
    response.once('close', () => clients.delete(client))
    send(client)
  }
}
