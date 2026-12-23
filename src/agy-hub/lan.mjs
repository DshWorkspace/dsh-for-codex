import { once } from 'node:events'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

// 入口和可选的 Telegram Link 都只从本用户的 agy-hub 配置目录启用。
export function hubConfigDirectory() {
  const config = process.env.XDG_CONFIG_HOME
  return join(config && isAbsolute(config) ? config : join(homedir(), '.config'), 'agy-hub')
}

// 已独占对应回环端口。只清理本用户异常退出后拒绝连接的套接字，保留活动监听和普通文件。
async function clearStaleSocket(path, signal) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file?.isSocket() || file.uid !== process.getuid()) return
  const socket = connect({ path, signal })
  try {
    await once(socket, 'connect')
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error
    unlinkSync(path)
  } finally {
    socket.destroy()
  }
}

/** 只有显式配置的端口才提供 Nginx 上游。来源和套接字在同一用户目录，均不取自请求。 */
export async function listenLan(loopback, createListener, signal, warn) {
  if (process.platform !== 'linux') return
  const base = join(hubConfigDirectory(), loopback.port || '80')
  let value
  try {
    value = readFileSync(base + '.origin', 'utf8').trim()
  } catch (error) {
    if (error.code !== 'ENOENT') warn('无法读取局域网配置 ' + base + '.origin，仅提供本机入口。')
    return
  }
  const origin = URL.parse(value)
  if (origin?.protocol !== 'http:' || value !== origin.origin && value !== origin.origin + '/') {
    warn(base + '.origin 需要一个完整的 HTTP 来源地址，仅提供本机入口。')
    return
  }
  const entry = new URL(loopback)
  entry.hostname = origin.hostname
  entry.port = origin.port
  const path = base + '.sock'
  try {
    // Linux sockaddr_un 的文件路径最多 107 字节，不能让截断的路径指向别的入口。
    if (Buffer.byteLength(path) > 107) throw new Error('套接字路径过长')
    await clearStaleSocket(path, signal)
    signal.throwIfAborted()
    const server = createListener(entry)
    server.listen(path)
    await once(server, 'listening', { signal })
    return entry
  } catch (error) {
    signal.throwIfAborted()
    warn('无法监听 ' + path + '（' + (error.code ?? error.message) + '），仅提供本机入口。')
  }
}
