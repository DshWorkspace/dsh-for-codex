import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { antigravityPaths } from './antigravity-history.mjs'
import { mainSummaries, webConversation } from './antigravity-directory.mjs'
import { AcpHostError } from './errors.mjs'
import { openAcpTransport } from './transport.mjs'

export function webConversations(home, cwd) {
  const path = join(home, 'conversation_summaries.db')
  if (!existsSync(path)) return []
  try {
    const rows = mainSummaries(home)
    return rows.map(row => webConversation(row)).filter(row => row && (!cwd || row.cwd === cwd))
  } catch {
    throw new AcpHostError('无法读取 Antigravity 本机会话目录，请核对 agy 版本及数据目录。', 503)
  }
}

/** 本机页面和索引只读原生记录。远程客户端和后台投递首次需要 ACP 时才握手。
 * 远程每个会话单独持有工作进程，close 后重新打开可读到 Hub 已追加的轮次。 */
export function openAntigravityWeb(subprocess, config, owner, notify, permission) {
  const paths = antigravityPaths(config)
  if (!paths) throw new AcpHostError('无法确定 Antigravity 数据目录。', 400)
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const local = Promise.resolve({ antigravity: true, sessionCapabilities: { list: {} } })
  let writer
  return {
    antigravityHome: paths.home, signal,
    catalog: cwd => webConversations(paths.home, cwd),
    get ready() { return writer?.ready ?? local },
    get agent() { return writer?.agent },
    mcpServers: capabilities => writer.mcpServers(capabilities),
    activate() {
      signal.throwIfAborted()
      if (!writer) {
        const args = config.args.includes('--process-per-session') ? config.args : [...config.args, '--process-per-session']
        writer = openAcpTransport(subprocess, { ...config, args }, signal, notify, permission)
        writer.signal.addEventListener('abort', () => lifetime.abort(writer.signal.reason), { once: true })
      }
      return writer.ready
    },
    close: reason => lifetime.abort(reason),
  }
}
