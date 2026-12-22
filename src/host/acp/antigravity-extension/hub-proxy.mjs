import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { pipeline } from 'node:stream'

// 只缓冲 HTML 入口。资源、事件流和上传均保留背压，官方 CSP 与认证响应原样交付。
async function deliver(upstream, response, script) {
  const headers = { ...upstream.headers }
  delete headers.connection
  delete headers['keep-alive']
  if (script && upstream.statusCode === 200 && /^text\/html\b/i.test(headers['content-type']) && !headers['content-encoding']) {
    const body = (await new Response(upstream).text()).replace(/<\/head>/i, script + '</head>')
    delete headers['content-length']
    delete headers['etag']
    headers['cache-control'] = 'no-store'
    response.writeHead(200, headers)
    response.end(body)
    return
  }
  response.writeHead(upstream.statusCode, headers)
  pipeline(upstream, response, () => {})
}

/** 每个 Hub 只有一个回环端口。保留浏览器与 DSH 的跨源边界，按入口核对 Host 和 Origin。 */
export async function serveHubProxy(launch, signal, { port, assets, script, chatPage, local }) {
  let hub, entry
  const connections = new Set()
  const server = createServer((req, res) => forward(req, res))
  server.on('upgrade', (req, socket, head) => forward(req, socket, head))
  server.on('connection', socket => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    socket.on('error', () => socket.destroy())
  })

  function forward(req, downstream, head) {
    const websocket = head !== undefined
    const reject = status => {
      if (websocket || downstream.headersSent) return downstream.destroy()
      downstream.writeHead(status).end()
    }
    if (!entry || signal.aborted) return reject(503)
    const { origin, host } = req.headers
    if (host !== entry.host || !req.url.startsWith('/') || req.url.startsWith('//')
      || (origin !== undefined || websocket || !['GET', 'HEAD'].includes(req.method)) && origin !== entry.origin
      || websocket && req.headers.upgrade?.toLowerCase() !== 'websocket') return reject(403)
    if (local && local(req, downstream, entry, websocket)) return
    if (!websocket && assets.has(req.url)) {
      downstream.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      downstream.end(assets.get(req.url))
      return
    }
    const headers = { ...req.headers, host: hub.host }
    if (origin) headers.origin = hub.origin
    const inject = !websocket && req.method === 'GET' && chatPage(req.url)
    if (inject) {
      headers['accept-encoding'] = 'identity'
      delete headers['if-none-match']
      delete headers['if-modified-since']
    }
    const outgoing = request({ host: '127.0.0.1', port: hub.port, method: req.method, path: req.url, headers })
    const cancel = () => outgoing.destroy()
    downstream.once('close', cancel)
    outgoing.on('error', () => reject(502))
    outgoing.on('response', response => {
      if (websocket) { response.destroy(); return reject(502) }
      void deliver(response, downstream, inject && script).catch(() => reject(502))
    })
    if (!websocket) return req.pipe(outgoing)

    // 转发原握手及两个方向已读的首批字节，不解析帧或生成第二个认证会话。
    outgoing.on('upgrade', (reply, socket, initial) => {
      downstream.off('close', cancel)
      if (downstream.destroyed) return socket.destroy()
      socket.on('error', () => socket.destroy())
      socket.once('close', () => downstream.destroy())
      downstream.once('close', () => socket.destroy())
      const lines = ['HTTP/1.1 101 Switching Protocols']
      for (let i = 0; i < reply.rawHeaders.length; i += 2) lines.push(reply.rawHeaders[i] + ': ' + reply.rawHeaders[i + 1])
      downstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (initial.length) downstream.write(initial)
      if (head.length) socket.write(head)
      socket.pipe(downstream).pipe(socket)
    })
    outgoing.end()
  }

  signal.throwIfAborted()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const close = () => {
    server.close()
    for (const socket of connections) socket.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    // 先独占入口。端口冲突时不启动 agy，启动期间也不接受转发。
    hub = new URL(await launch())
    signal.throwIfAborted()
    entry = new URL(hub)
    entry.port = String(server.address().port)
    return entry.href
  } catch (error) {
    signal.removeEventListener('abort', close)
    close()
    throw error
  }
}
