import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocket, WebSocketServer } from 'ws'
import { codexTaskToolsConfig, codexTaskToolsServerName } from '../../src/host/codex-task-tools-config.mjs'

const unknownMethod = { code: -32601, message: 'Method not found' }

export async function taskMcp(t, handler, { initializeDelay = 0, caller, prepare, toolsConfig = codexTaskToolsConfig, env } = {}) {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime', 'task-mcp-'))
  const socketPath = join(directory, 'app.sock')
  const http = createServer()
  const ws = new WebSocketServer({ server: http })
  const calls = []
  ws.on('connection', client => {
    client.on('message', bytes => {
      const { id, method, params } = JSON.parse(bytes)
      if (method === 'initialize') {
        const reply = () => client.send(JSON.stringify({ id, result: { userAgent: 'test' } }))
        if (initializeDelay) {
          const timer = setTimeout(reply, initializeDelay)
          client.once('close', () => clearTimeout(timer))
        } else reply()
      } else if (method !== 'initialized') {
        calls.push([method, params])
        const reply = handler(method, params)
        if (reply !== false && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ id, ...(reply ?? { error: unknownMethod }) }))
        }
      }
    })
  })
  http.listen(socketPath)
  await once(http, 'listening')
  const profile = await prepare?.(directory, socketPath) ?? directory
  const { command, args } = toolsConfig(socketPath, profile)['mcp_servers.' + codexTaskToolsServerName]
  const child = spawn(command, args, { env })
  const childClosed = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  const pending = new Map()
  const output = createInterface({ input: child.stdout })
  output.on('line', line => {
    const frame = JSON.parse(line)
    pending.get(frame.id)?.resolve(frame)
    pending.delete(frame.id)
  })
  void childClosed.then(([exitCode, signal]) => {
    for (const { reject } of pending.values()) {
      reject(new Error(`Task MCP exited (${exitCode ?? signal}): ${stderr}`))
    }
  })
  t.after(async () => {
    child.stdin.end()
    child.kill()
    await childClosed
    for (const client of ws.clients) client.terminate()
    ws.close()
    const closed = once(http, 'close')
    http.close()
    await closed
    await rm(directory, { recursive: true, force: true })
  })
  let id = 0
  const send = frame => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
  function request(method, params) {
    const { promise, resolve, reject } = Promise.withResolvers()
    pending.set(++id, { resolve, reject })
    send({ id, method, params })
    return promise
  }
  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1' }, capabilities: {},
  })
  assert.equal(initialized.result?.protocolVersion, '2025-11-25')
  send({ method: 'notifications/initialized' })
  const invoke = (name, args, meta = caller) => request('tools/call', { name, arguments: args, _meta: meta })
  return {
    calls, request, invoke, directory,
    notifyAppServer(method, params) {
      for (const client of ws.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ method, params }))
      }
    },
    async call(...args) {
      const response = await invoke(...args)
      assert.ok(response.result, JSON.stringify(response.error))
      assert.equal(response.result.isError ?? false, false, JSON.stringify(response.result.content))
      return JSON.parse(response.result.content[0].text)
    },
    async fail(name, args, error, meta) {
      const response = await invoke(name, args, meta)
      assert.ok(response.error || response.result?.isError, JSON.stringify(response.result))
      assert.match(response.error?.message ?? response.result.content[0].text, error)
    },
  }
}
