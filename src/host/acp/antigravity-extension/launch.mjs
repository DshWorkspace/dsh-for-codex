import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { waitForRead } from '../../../shared/wait-for-read.js'

// --hub-port=0 在 agy 中表示固定的 4400，不能用来隔离同时打开的会话。
export async function localPort() {
  await using server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

// stdout 含有凭据。只提取本进程实际监听的回环入口，不将原行或解析错误交给日志。
export async function readHubUrl(stdout, port, signal) {
  const ready = Promise.withResolvers()
  const lines = createInterface({ input: stdout })
  const fail = () => ready.reject(new Error('agy 未返回启动地址。'))
  lines.on('error', fail)
  lines.once('close', fail)
  lines.on('line', line => {
    const match = /http:\/\/(?:localhost|127\.0\.0\.1):\d+\/[^\s\x1b]+/.exec(line)
    if (!match || !URL.canParse(match[0])) return
    const url = new URL(match[0])
    if (url.port === String(port) && url.hash) ready.resolve(url.href)
  })
  try {
    return await waitForRead(ready.promise, AbortSignal.any([signal, AbortSignal.timeout(60000)]))
  } finally {
    lines.close()
    stdout.resume()
  }
}
