import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { json, readJsonBody } from '../json-route.mjs'
import { connectAcpService, serviceCall, serviceStream } from './service-launch.mjs'
import { AcpHostError, publicAcpError } from './errors.mjs'
import { createAcpFiles } from './files.mjs'
import { hubParent } from '../../shared/acp-presets.js'

// 逐个注册现有网页入口。请求 URL、请求头和请求体都不能选择内部 IPC 操作。
const operations = [
  ['agents', 'GET'], ['quota', 'GET'], ['sessions', 'GET'], ['watch', 'GET'], ['action', 'POST'],
  ['session-references', 'POST'], ['session-export', 'GET'], ['hub', 'POST'],
]

/** 插件只持有一个 Profile 的客户端。连接失效后，下一个请求重新握手，绝不重放原请求。 */
export async function openAcpClient(profile, settings, owner, attachments, warn, inputs) {
  let connection
  let opening
  let draining = []
  const lifetime = signal => signal ? AbortSignal.any([owner, signal]) : owner

  async function configure(session) {
    const agents = settings.revision ? [] : settings.agents
    draining = await serviceCall(session, '/configure', { agents }, owner)
  }

  async function open() {
    const enabled = settings.agents.some(agent => agent.enabled !== false)
    const session = await connectAcpService(profile, enabled, owner)
    if (!session) return
    const close = () => session.destroy()
    owner.addEventListener('abort', close, { once: true })
    session.once('close', () => {
      owner.removeEventListener('abort', close)
      if (connection === session) { connection = undefined; draining = [] }
    })
    try {
      await configure(session)
      const stream = serviceStream(session, '/draining', {}, owner)
      const lines = createInterface({ input: stream })
      lines.on('error', close)
      lines.on('line', line => {
        if (connection !== session) return
        // 服务异常退出时 readline 还会交付末尾的残帧。
        try { draining = JSON.parse(line) } catch { close() }
      })
      stream.once('close', close)
      connection = session
      return session
    } catch (error) {
      close()
      throw error
    }
  }

  function connected() {
    owner.throwIfAborted()
    if (connection && !connection.destroyed && !connection.closed) return connection
    return opening ??= open().finally(() => { opening = undefined })
  }

  async function sync() {
    try {
      if (connection) await configure(connection)
      else await connected()
    } catch (error) {
      connection?.destroy()
      if (!owner.aborted) warn(publicAcpError(error).message)
    }
  }
  await sync()
  owner.throwIfAborted()
  owner.addEventListener('abort', settings.subscribe(sync), { once: true })

  const call = async (path, body, signal) => serviceCall(await connected(), path, body, lifetime(signal))
  const workspace = async (agentId, sessionId) => {
    const session = await connected()
    if (session) return serviceCall(session, '/workspace', { agentId, sessionId }, owner)
  }
  const files = createAcpFiles(attachments, workspace, owner, (agentId, sessionId, attachmentId, name) =>
    call('/file', { agentId, sessionId, attachmentId, name }))

  async function forward(path, request) {
    // DSH 的精确路由只允许 owner。Hub 入口还要求同源的回环页面，不能按请求体指定目标。
    if (path === '/api/acp/hub') {
      const origin = request.headers.get('origin')
      const page = origin && URL.canParse(origin) && new URL(origin)
      if (!page || page.origin !== origin || !hubParent(page) || page.host !== request.headers.get('host')) {
        return json({ error: 'Antigravity Web UI 仅供本机浏览器使用。' }, 403)
      }
    }
    const session = await connected()
    if (!session) return path === '/api/acp/agents' ? json({ agents: [] }) : new Response(null, { status: 404 })
    const input = { search: new URL(request.url).search }
    if (request.method === 'POST') {
      const body = input.body = await readJsonBody(request)
      if (body?.action === 'prompt' && Array.isArray(body.content)) {
        input.files = []
        for (const part of body.content) {
          if (part?.type !== 'file') continue
          const file = files.resolve(body.agentId, body.sessionId, part.receiptId)
          if (file) input.files.push([part.receiptId, file])
        }
      }
    }
    const signal = lifetime(request.signal)
    const action = input.body
    if (path === '/api/acp/action' && action?.action === 'search' && action.userInputs === true && action.stream === true
      && typeof action.query === 'string' && action.query.trim() && Array.isArray(action.sessionIds)) {
      const index = inputs?.(session, action.agentId)
      if (index) return index.response(action, signal)
    }
    const stream = serviceStream(session, path, input, signal)
    if (inputs && (path === '/api/acp/sessions' || ['rewind', 'delete'].includes(action?.action))) {
      const id = action?.agentId ?? new URL(request.url).searchParams.get('agentId')
      stream.once('end', () => { if (!session.closed) inputs(session, id)?.warm() })
    }
    // 服务意外退出可只产生 close，没有响应头或 error。
    const closed = new AbortController()
    stream.once('close', () => closed.abort())
    const [headers] = await once(stream, 'response', { signal: closed.signal })
    const { ':status': status, ...fields } = headers
    // 以字节计量背压，避免将底层的字节水位误作允许积压的快照数量。
    const body = Readable.toWeb(stream, { strategy: { highWaterMark: stream.readableHighWaterMark, size: part => part.byteLength } })
    return new Response(body, { status, headers: Object.entries(fields) })
  }

  const routes = operations.map(([name, method]) => {
    const path = '/api/acp/' + name
    return {
      path, methods: [method], requestBody: 'buffered',
      async fetch(request) {
        try {
          return await forward(path, request)
        } catch (error) {
          const failure = error instanceof AcpHostError ? error : new AcpHostError('ACP 服务连接已断开，请核对原会话。', 503)
          return json({ error: failure.message }, failure.status)
        }
      },
    }
  })

  async function send(id, text, pending, recover, save, signal) {
    const session = await connected()
    if (!session) throw new AcpHostError('ACP 定时投递不可用。', 503)
    const stream = session.request({ ':method': 'POST', ':path': '/schedule/send' }, { signal: lifetime(signal) })
    const lines = createInterface({ input: stream })
    try {
      stream.write(JSON.stringify({ id, text, pending, recover }) + '\n')
      for await (const line of lines) {
        const result = JSON.parse(line)
        if (result.error) throw new AcpHostError(result.error, result.status)
        if (result.value) return result.value
        await save(result.save ? pending : undefined)
        stream.write('saved\n')
      }
      throw new AcpHostError('ACP 服务已断开，无法确认这次定时投递。', 503)
    } finally {
      lines.close()
      stream.close()
    }
  }

  return { routes: [...files.routes, ...routes], workspace, drainingAgents: () => draining,
    schedule: { send, validate: (id, signal) => call('/schedule/validate', { id }, signal),
      outstanding: (id, messageId) => call('/schedule/outstanding', { id, messageId }) } }
}
