import { once } from 'node:events'
import { readFile } from 'node:fs'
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

/** 回环入口始终排在首位。只有独立命令能为同一 Hub 增加局域网入口。 */
export async function serveHubProxy(launch, signal, { port, assets, script, chatPage, local, listenLan }) {
  let hub, loopback
  const connections = new Set()
  const servers = []

  // 入口由监听器确定，不能通过 Host 或转发头切换。回环入口先占端口，启动完成才有地址。
  function createListener(entry) {
    const server = createServer((req, res) => forward(entry ?? loopback, req, res))
    server.on('upgrade', (req, socket, head) => forward(entry ?? loopback, req, socket, head))
    server.on('connection', socket => {
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
      socket.on('error', () => socket.destroy())
    })
    servers.push(server)
    return server
  }

  function forward(entry, req, downstream, head) {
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
      downstream.setHeader('cache-control', 'no-store')
      downstream.setHeader('content-type', 'text/javascript; charset=utf-8')
      const asset = assets.get(req.url)
      // 独立命令内置脚本内容。嵌入页按请求读取安装包，文件地址只取自固定映射。
      if (!(asset instanceof URL)) return downstream.end(asset)
      return readFile(asset, (error, body) => {
        if (error) return reject(error.code === 'ENOENT' ? 404 : 500)
        downstream.end(body)
      })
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
  const server = createListener()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const close = () => {
    for (const listener of servers) listener.close()
    for (const socket of connections) socket.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    // 先独占入口。端口冲突时不启动 agy，启动期间也不接受转发。
    hub = new URL(await launch())
    signal.throwIfAborted()
    loopback = new URL(hub)
    loopback.port = String(server.address().port)
    const lan = await listenLan?.(loopback, createListener)
    signal.throwIfAborted()
    return lan ? [loopback.href, lan.href] : [loopback.href]
  } catch (error) {
    signal.removeEventListener('abort', close)
    close()
    throw error
  }
}
