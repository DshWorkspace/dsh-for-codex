import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../../../package.json' with { type: 'json' }

// 握手协议独立于插件发行版本。服务代码相异但协议相同的实例仍能收尾。
export const protocol = 2
export const identity = 'dsh-acp'
export const transportOptions = {
  // 只协商预共享密钥套件，双方持有同一 Profile 的随机密钥才能完成握手。
  minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'PSK-AES256-GCM-SHA384', ALPNProtocols: ['h2'],
}

export async function serviceLocation(profile) {
  const directory = join(await realpath(profile.dir), 'dsh-codex', 'acp-service')
  const id = createHash('sha256').update(directory).digest('hex').slice(0, 32)
  // Linux 抽象套接字不会遗留失效文件，也不受 Profile 路径长度影响。
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\dsh-acp-' + id
    : process.platform === 'linux' ? '\0dsh-acp-' + id : '/tmp/dsh-acp-' + id + '.sock'
  return { directory, id, path, credential: join(directory, 'key'), lock: join(directory, 'owner') }
}

/** 同版本重装可能保留本模块。Host 在每次建立连接时重新核对磁盘，服务只保留启动时的摘要。 */
export async function serviceBuild() {
  const hash = createHash('sha256').update(JSON.stringify([pkg.version, pkg.dependencies]))
  const dir = new URL('./', import.meta.url)
  const files = (await readdir(dir, { recursive: true })).filter(file => file.endsWith('.mjs')).sort()
  files.push('../acp-settings.mjs', '../acp-configuration.mjs', '../subscription-quota.mjs', '../subscription-quota-providers.mjs',
    '../../shared/acp-history.js', '../../shared/acp-presets.js', '../../shared/acp-files.js')
  for (const content of await Promise.all(files.map(file => readFile(new URL(file, dir))))) hash.update(content)
  return hash.digest('hex')
}
