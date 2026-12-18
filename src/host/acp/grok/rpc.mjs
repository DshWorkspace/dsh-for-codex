import { connect } from 'node:http2'
import { createConnection } from 'node:net'
import { AcpHostError } from '../transport.mjs'

const service = 'agent.v1.AgentHostService'
const grok = 'grok.agenthost.v1.GrokAgentHostService'

/** Agent Host 在本机套接字上使用明文 HTTP/2。Connect 流以一个标记字节和四字节大端长度分帧。 */
export function openDaemon(path, signal) {
  const client = connect('http://localhost', { createConnection: () => createConnection(path) })
  const close = () => client.destroy()
  signal.addEventListener('abort', close, { once: true })
  client.on('error', close)
  client.once('close', () => signal.removeEventListener('abort', close))
  function request(method, input, stream, stop) {
    const body = Buffer.from(JSON.stringify(input))
    const headers = {
      ':method': 'POST', ':path': '/' + (method.startsWith('Grok.') ? grok + '/' + method.slice(5) : service + '/' + method),
      'connect-protocol-version': '1', 'content-type': stream ? 'application/connect+json' : 'application/json',
    }
    const req = client.request(headers, { signal: stop ?? signal })
    // 异步迭代在 end 后移除错误监听，HTTP/2 到 close 才解除取消信号。
    // 接住这段间隔内迟到的 abort，读取期间的错误仍由迭代器抛给调用方。
    req.on('error', () => {})
    if (stream) {
      const header = Buffer.alloc(5)
      header.writeUInt32BE(body.length, 1)
      req.write(header)
    }
    req.end(body)
    return req
  }
  async function call(method, input = {}, stop) {
    const req = request(method, input, false, stop)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (data.code && data.message) throw Object.assign(new Error(data.message), { code: data.code })
    return data
  }
  async function* watch(method, input, stop) {
    const req = request(method, input, true, stop)
    // 长历史帧常分散在很多 16 KiB 块中，逐块累加，完整后只拷贝一次。
    const header = Buffer.alloc(5)
    let offset = 0
    let length = 0
    let parts = []
    for await (const chunk of req) {
      let pos = 0
      while (pos < chunk.length) {
        if (offset < 5) {
          const copied = chunk.copy(header, offset, pos, pos + 5 - offset)
          offset += copied
          pos += copied
          if (offset < 5) break
          if (header[0] !== 0 && header[0] !== 2) throw new AcpHostError('不支持的 Grok 数据帧。')
          length = header.readUInt32BE(1)
        }
        const part = chunk.subarray(pos, pos + length + 5 - offset)
        parts.push(part)
        pos += part.length
        offset += part.length
        if (offset < length + 5) break
        const data = JSON.parse(Buffer.concat(parts, length).toString())
        if (header[0] === 2) {
          if (data.error) throw new Error(data.error.message)
          return
        }
        parts = []
        offset = 0
        yield data
      }
    }
    throw new AcpHostError('Grok Agent Host 连接已中断。', 503)
  }
  return { call, watch, close, get closed() { return client.destroyed || client.closed } }
}
