import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'

/** 在隔离的本机套接字上验证能力路由的 RPC 与异步通知。 */
export async function nativeRpc(t, respond) {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime', 'cap-'))
  const socketPath = join(directory, 'app.sock')
  const http = createServer()
  const sockets = new WebSocketServer({ server: http })
  const calls = []
  const owner = new AbortController()
  function notify(method, params) {
    for (const client of sockets.clients) client.send(JSON.stringify({ method, params }))
  }
  sockets.on('connection', client => client.on('message', async raw => {
    const { id, method, params } = JSON.parse(raw.toString())
    if (method === 'initialized') return
    if (method !== 'initialize') calls.push({ method, params })
    try {
      const result = method === 'initialize' ? { codexHome: directory } : await respond(method, params, notify)
      client.send(JSON.stringify({ id, result }))
    } catch (error) {
      client.send(JSON.stringify({ id, error: { code: -32602, message: error.message } }))
    }
  }))
  http.listen(socketPath)
  await once(http, 'listening')
  t.after(async () => {
    owner.abort()
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    const closed = once(http, 'close')
    http.close()
    await closed
    await rm(directory, { recursive: true, force: true })
  })
  return { socketPath, signal: owner.signal, calls, notify }
}
