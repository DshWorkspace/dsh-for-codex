import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { antigravityDirectories } from '../host/acp/antigravity-directory.mjs'
import { localPort, readHubUrl } from '../host/acp/antigravity-extension/launch.mjs'
import { serveStandalone } from './entry.mjs'
import { notifyTelegramLink } from './telegram-link.mjs'

// 入口端口归代理。保留其他参数的顺序和当前进程环境，不通过 shell 重组命令行。
export function hubArguments(argv) {
  let port = 4400
  const args = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      args.push(...argv.slice(i))
      break
    }
    const match = /^--hub-port(?:=(.*))?$/.exec(arg)
    if (!match) {
      // agy 1.6.1 的 acp 接受两种拼写，--hub 只接受下划线。
      args.push(arg.replace(/^--(?:gemini-dir|app-data-dir)(?==|$)/, flag => '--' + flag.slice(2).replaceAll('-', '_')))
      continue
    }
    const value = match[1] ?? argv[++i]
    if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('请为 --hub-port 指定有效端口。')
    port = Number(value) || 4400
  }
  return { port, args }
}

// 启动链接本身授予本次访问权。重定向标准输出时不要让它进入日志。
function showEntries(addresses) {
  const text = addresses.join('\n') + '\n'
  const terminal = process.stdout.isTTY ? process.stdout : process.stderr.isTTY ? process.stderr : undefined
  if (terminal) terminal.write(text)
  else writeFileSync(process.platform === 'win32' ? 'CONOUT$' : '/dev/tty', text, { flag: 'r+' })
}

/** 代理和本次 agy 子进程共同退出，不管理同机的其他 Hub。 */
export async function runHub(argv, page) {
  const { port, args } = hubArguments(argv)
  const paths = antigravityDirectories(args, process.env)
  const warn = message => console.error('agy-hub: ' + message)
  if (!paths) warn('无法确定会话库，已停用目录同步。')
  const lifetime = new AbortController()
  const { signal } = lifetime
  let child, done, stopping
  function stop(name) {
    if (stopping) return
    stopping = name
    lifetime.abort()
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.kill(name)
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      timer.unref()
      void done.then(() => clearTimeout(timer))
    }
  }
  async function launch() {
    const internal = await localPort()
    signal.throwIfAborted()
    child = spawn('agy', ['--hub', '--hub-port=' + internal, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
    // agy 的原始输出可能包含完整地址和登录信息。只报告可确认的启动错误。
    done = new Promise(resolve => {
      child.once('error', error => {
        if (!child.pid) resolve({ error })
      })
      child.once('exit', (code, name) => resolve({ code, name }))
    })
    void done.then(() => lifetime.abort())
    return readHubUrl(child.stdout, internal, signal)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const name of signals) process.on(name, stop)
  try {
    const addresses = await serveStandalone(launch, port, paths, page, signal, warn)
    try {
      showEntries(addresses)
    } catch {
      warn('无法向终端显示启动地址，请在交互式终端内运行 agy-hub。')
      stop('SIGTERM')
      await done
      return 1
    }
    // 只在两条链接都交付终端后更新本端口的消息。回环链接和官方原始地址不离开本机。
    const [, lan] = addresses
    if (lan) notifyTelegramLink(lan, port, signal, warn)
    await done
  } catch (error) {
    if (!stopping) {
      if (error.code === 'EADDRINUSE') {
        throw new Error('端口 ' + port + ' 已占用，请使用 --hub-port 指定其他端口或先退出旧 Hub。')
      }
      stop('SIGTERM')
      const result = await done
      if (result?.error?.code === 'ENOENT') throw new Error('在 PATH 中找不到 agy。')
      warn('无法启动本机 Hub，请检查 agy、参数和登录状态。')
      return result?.code || 1
    }
  } finally {
    for (const name of signals) process.off(name, stop)
    lifetime.abort()
  }
  const result = await done
  return result?.code ?? 128 + constants.signals[result?.name ?? stopping]
}
