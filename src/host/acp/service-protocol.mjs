import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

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

const source = new URL('../../', import.meta.url)
// 源码运行时直接使用聊天投影，安装包只带构建后的导出模块。服务和握手必须选择同一份代码。
const bundled = !existsSync(new URL('client/', source))
const bundle = '../dist/session-markdown.mjs'
export const markdownModule = new URL(bundled ? bundle : 'host/session-markdown.mjs', source)

/** 同版本重装可能保留本模块。Host 在每次建立连接时重新核对磁盘，服务只保留启动时的摘要。 */
export async function serviceBuild() {
  const pkg = JSON.parse(await readFile(new URL('../package.json', source), 'utf8'))
  const hash = createHash('sha256').update(JSON.stringify([pkg.version, pkg.dependencies]))
  // 服务跨目录引用审批、工作树、附件和事件转换，手列依赖很容易漏掉间接引用。
  const files = (await readdir(source, { recursive: true })).filter(file => /\.m?js$/.test(file)).sort()
  if (bundled) files.push(bundle)
  const contents = await Promise.all(files.map(file => readFile(new URL(file, source))))
  for (const [index, content] of contents.entries()) {
    hash.update(JSON.stringify([files[index], content.length])).update(content)
  }
  return hash.digest('hex')
}
