import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { connect } from 'node:http2'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as secureConnect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { identity, protocol, serviceBuild, serviceLocation, transportOptions } from './service-protocol.mjs'
import { AcpHostError } from './errors.mjs'

const unavailable = () => new AcpHostError('无法连接或验证此 Profile 的 ACP 服务。', 503)

async function launch(profile, id) {
  const entry = fileURLToPath(new URL('./service.mjs', import.meta.url))
  const args = [process.execPath, entry, profile.dir, profile.installAnchor]
  if (profile.home) args.push(profile.home)
  // --scope 保留当前工作目录及 DSH 的启动环境，同时脱离 Web 服务的控制组。
  const cgroup = process.platform === 'linux' && await readFile('/proc/self/cgroup', 'utf8')
  const managed = cgroup && /\/user@\d+\.service\/.*\.service(?:\/|$)/m.test(cgroup)
  if (managed) args.unshift('systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=dsh-acp-' + id, '--')
  const child = spawn(args[0], args.slice(1), { detached: true, stdio: 'ignore', windowsHide: true })
  await once(child, 'spawn')
  child.unref()
  return child
}

export async function dial(path, psk, signal) {
  const socket = secureConnect({ ...transportOptions, path,
    pskCallback: () => ({ identity, psk }),
    // PSK 没有证书上的主机名。密钥验证由 TLS 握手完成，不允许回退至证书套件。
    checkServerIdentity: () => undefined,
  })
  try {
    await once(socket, 'secureConnect', { signal })
    if (!socket.authorized || socket.alpnProtocol !== 'h2') throw unavailable()
    const session = connect('https://localhost', { createConnection: () => socket })
    // 每次请求和订阅单独感知断线。不能重放尚未收到回执的写入。
    session.on('error', () => {})
    return session
  } catch (error) {
    socket.destroy()
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw unavailable()
  }
}

/** 启动锁覆盖探测、换代和新实例握手。只有地址不存在或已拒绝连接才允许拉起服务。 */
export async function connectAcpService(profile, enabled, signal) {
  const location = await serviceLocation(profile)
  const { directory, path, credential, id } = location
  if (!enabled && !await readFile(credential).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })) return
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return withFileLock(join(directory, 'launch'), async () => {
    const psk = await readFile(credential).catch(async error => {
      if (error.code !== 'ENOENT') throw error
      const key = randomBytes(32)
      await writeFileAtomic(credential, key, { mode: 0o600 })
      return key
    })
    if (psk.length !== 32) throw unavailable()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    const build = await serviceBuild()
    let child
    while (true) {
      deadline.throwIfAborted()
      const session = await dial(path, psk, deadline)
      if (!session) {
        if (!enabled) return
        if (!child) child = await launch(profile, id)
        else if (child.exitCode != null || child.signalCode != null) throw unavailable()
        await delay(50, undefined, { signal: deadline })
        continue
      }
      try {
        const hello = await serviceCall(session, '/hello', { identity, protocol, build }, deadline)
        if (hello.identity !== identity || hello.id !== id) throw unavailable()
        if (hello.retiring) {
          session.destroy()
          await delay(50, undefined, { signal: deadline })
          continue
        }
        if (hello.protocol !== protocol) throw new AcpHostError('此 Profile 的 ACP 服务协议不兼容，原实例仍在使用中。', 503)
        session.inputIndex = hello.inputIndex === true
        session.indexedReplies = hello.indexedReplies === true
        return session
      } catch (error) {
        session.destroy()
        throw error
      }
    }
  }, { signal, waitMs: 12_000 })
}

/** 一个业务请求独占一个 HTTP/2 流，撤销流不影响其他会话。 */
export function serviceStream(session, path, input, signal) {
  signal.throwIfAborted()
  if (!session || session.closed || session.destroyed) throw unavailable()
  const stream = session.request({ ':method': 'POST', ':path': path }, { signal })
  stream.on('error', () => {})
  stream.end(JSON.stringify(input))
  return stream
}

export async function serviceCall(session, path, input, signal) {
  const stream = serviceStream(session, path, input, signal)
  const result = await new Response(stream).json().catch(() => { throw unavailable() })
  if (result.error) throw new AcpHostError(result.error, result.status)
  return result.value
}
