import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, unlinkSync } from 'node:fs'
import { createSecureServer } from 'node:http2'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { identity, transportOptions } from './acp/service-protocol.mjs'
import { dial, serviceCall } from './acp/service-launch.mjs'

const file = directory => join(directory, 'delegation-host.json')

/** 任务 MCP 是 App Server 的子进程，无法直接访问 Web Host 的插件和提交队列。
 * 复用 ACP 的本机双向认证。每次调用重读 Profile 地址，允许 Host 热更新，绝不重放写请求。 */
export function delegationHost(directory) {
  if (!directory) return
  try {
    return JSON.parse(readFileSync(file(directory), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function callDelegationHost(directory, input, signal) {
  const host = delegationHost(directory)
  const connection = host && await dial(host.path, Buffer.from(host.key, 'base64'), signal)
  if (!connection) throw new Error('委派服务未连接，请检查同一 Profile 的 dsh-orchestrator。')
  try {
    return await serviceCall(connection, '/delegate', input, signal)
  } finally {
    connection.destroy()
  }
}

/** 仅发布给本机同一 Profile 的 MCP。连接关闭后已提交的操作仍由 Host 负责保存回执。 */
export async function openDelegationHost(directory, run, signal) {
  const psk = randomBytes(32)
  const id = randomUUID()
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\dsh-delegate-' + id
    : process.platform === 'linux' ? '\0dsh-delegate-' + id : join(directory, 'delegate-' + id + '.sock')
  const server = createSecureServer({ ...transportOptions, pskCallback: (_, name) => name === identity ? psk : null })
  const peers = new Set()
  server.on('session', session => {
    peers.add(session)
    session.on('error', () => {})
    session.once('close', () => peers.delete(session))
  })
  server.on('stream', async (stream, headers) => {
    stream.on('error', () => {})
    try {
      if (headers[':path'] !== '/delegate') throw new Error('未知的委派操作。')
      const input = await new Response(stream).json()
      if (stream.destroyed || signal.aborted) return
      const value = await run(input)
      if (!stream.destroyed) stream.end(JSON.stringify({ value }))
    } catch (error) {
      if (!stream.destroyed) stream.end(JSON.stringify({ error: error.message, status: 400 }))
    }
  })
  function close() {
    server.close()
    for (const peer of peers) peer.destroy()
    if (delegationHost(directory)?.path === path) unlinkSync(file(directory))
  }
  try {
    server.listen(path)
    await once(server, 'listening')
    signal.throwIfAborted()
    await writeFileAtomic(file(directory), JSON.stringify({ path, key: psk.toString('base64') }),
      { mode: 0o600, dirMode: 0o700 })
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
  } catch (error) {
    close()
    throw error
  }
}
