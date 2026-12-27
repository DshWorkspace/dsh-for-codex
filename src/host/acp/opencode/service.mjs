import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { OpenCode } from '@opencode/client'
import { Service } from '@opencode/client/service'
import { AcpHostError } from '../errors.mjs'

const unavailable = () => new AcpHostError('无法连接本机 OpenCode 2.x 共享服务，请用 opencode service status 核对运行状态。', 503)
const startup = new WeakMap()
const run = promisify(execFile)

// 只探测当前来源的本机注册。SDK 的 ensure 在连续超时后可能终止原进程，不能用于观察共享服务。
async function discover(file) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw unavailable()
  const { url, pid } = JSON.parse(await readFile(file, 'utf8'))
  const address = new URL(url)
  if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)
    || !Number.isSafeInteger(pid) || pid <= 0) throw unavailable()
  const endpoint = await Service.discover({ file })
  if (endpoint?.url === url) return endpoint
  // 过期的注册只有在原进程确实已退出时才能交给 CLI 重新启动。
  try { process.kill(pid, 0) } catch (error) {
    if (error.code === 'ESRCH' && !endpoint) return
  }
  throw unavailable()
}

async function command(config, signal, ...args) {
  try {
    // LocalSubprocessRuntime 在 owner 释放时也会结束已经分离的后代。只等待官方启动命令，
    // 复用 DSH 的凭据过滤，后台归 OpenCode 所有，独立于插件和 Profile 的生存期。
    const { stdout } = await run(config.command, ['service', ...args], {
      env: { ...scrubbedParentEnv(), ...config.env }, signal, windowsHide: true,
    })
    return stdout.trim()
  } catch {
    throw new AcpHostError('无法启动 OpenCode 共享服务，请检查 OpenCode 2.x 命令和服务设置。', 503)
  }
}

async function start(config, file, signal) {
  const disabled = await command(config, signal, 'get', 'disabled')
  if (disabled === 'true') throw new AcpHostError('OpenCode 已禁用共享后台，请在本机启用或手动启动服务。', 409)
  if (disabled !== 'false') throw unavailable()
  // 设置读取期间终端可能已启动服务。已有注册只探测，不能经由 CLI 触发强制恢复。
  if (!await discover(file)) await command(config, signal, 'start')
}

/** 按来源首次连接时自动启动。重连只重新发现，避免每次订阅重试都执行 CLI 或重启用户停止的服务。 */
export async function openCodeClient(config, signal) {
  const { env = {} } = config
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const state = (env.XDG_STATE_HOME ?? process.env.XDG_STATE_HOME) || join(home, '.local', 'state')
  const file = join(state, 'opencode', 'service.json')
  const setup = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  let endpoint
  try {
    endpoint = await discover(file)
    if (!endpoint) {
      if (!startup.has(config)) startup.set(config, start(config, file, setup))
      await startup.get(config)
      endpoint = await discover(file)
    }
  } catch (error) {
    if (error instanceof AcpHostError) throw error
    throw unavailable()
  }
  setup.throwIfAborted()
  if (!endpoint) throw unavailable()
  startup.set(config, Promise.resolve())
  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
    fetch(url, init) {
      const signals = [signal]
      if (init.signal) signals.push(init.signal)
      if (url.pathname !== '/api/event') signals.push(AbortSignal.timeout(30_000))
      return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any(signals) })
    },
  })
}
