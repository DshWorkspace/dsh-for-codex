import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http2'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createAcpRuntime } from '../../src/host/acp/routes.mjs'
import { acpRequests, fixtureAgent } from './acp-agent.mjs'

const cwd = process.cwd()
export const id = 'existing'
const agentId = 'fixture'

// 真实 HTTP/2 和 Connect 帧。刻意拆开长度字段，并在同一个数据块放入同 eventId 的快照与运行通知。
function frame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

export async function setup(t, { managed = false, signedIn = !managed, catalog, checkpoints, getBlobs, queued, interactions,
  mcp, keepInteractions, getTitle } = {}) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(cwd, '.runtime', 'native-'))
  const socket = join(dir, 'grok.sock')
  const owner = new AbortController()
  const cli = fixtureAgent(join(dir, 'cli.jsonl'), 'grok')
  const ctx = new Context()
  const server = createServer()
  const peers = new Set()
  const requests = []
  const watches = new Map()
  let row = { sessionId: id, workspace: { workspacePaths: [cwd] }, runningTurnId: 'external' }
  let queue = []
  const events = method => watches.get(method)
  const push = (method, value) => events(method).write(frame(value))
  server.on('session', peer => {
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
  })
  server.on('stream', async (stream, headers) => {
    const method = headers[':path'].split('/').at(-1)
    const streaming = headers['content-type'] === 'application/connect+json'
    const chunks = []
    for await (const part of stream) chunks.push(part)
    const params = JSON.parse(Buffer.concat(chunks).subarray(streaming ? 5 : 0))
    requests.push({ method, params })
    stream.respond({ ':status': 200, 'content-type': headers['content-type'] })
    const reply = data => stream.end(JSON.stringify(data))
    if (streaming) {
      watches.set(method, stream)
      if (method === 'AttachSession') {
        if (managed || params.sessionId !== id) return push(method, { conversationState: {} })
        const conversationState = checkpoints?.[id]?.checkpoint?.conversationState ?? {}
        const data = Buffer.concat([frame({ eventId: '3', conversationState }),
          frame({ eventId: '3', turnStarted: { turnId: 'external' } }),
          frame({ eventId: '4', interactionUpdate: { userMessageAppended: { userMessage: { text: 'terminal', messageId: 'user-1' } } } }),
          frame({ eventId: '5', interactionUpdate: { textDelta: { text: '第一段' } } })])
        stream.write(data.subarray(0, 2))
        stream.write(data.subarray(2))
      } else if (method === 'SignInMcpServer') push(method, { openUrl: { url: mcp.url } })
      else if (method === 'WatchSessionInteractions') push(method, { snapshot: { interactions } })
      else push(method, { snapshot: method === 'WatchSessions' ? { sessions: [row] } : {} })
      return
    }
    switch (method) {
      case 'GetDaemonInfo': return reply({ processPid: process.pid, apiSchemaRevision: '1',
        capabilities: ['agent_host_read_session.v1', ...(getTitle ? ['session_title_query.v2'] : [])] })
      case 'RegisterAgentHostClient': return reply({})
      case 'ListMcpServers': return reply({ servers: mcp.servers })
      case 'ListSessions': return reply({ sessions: catalog ?? [row] })
      case 'ListModels':
        // 订阅登录由 CLI 在第一次带工作目录的请求中交给 daemon，握手成功并不代表已登录。
        if (!signedIn && !(await cli.messages()).some(entry => entry.method === 'list' && entry.cwd === cwd)) {
          return reply({ code: 'failed_precondition', message: 'listing models needs an access token' })
        }
        return reply({ defaultModelId: 'default', models: [
          { modelId: 'default', displayName: 'Auto' }, { modelId: 'composer-2.5' }, { modelId: 'claude' },
          { modelId: 'grok-4.7', parameters: [{ id: 'reasoning_effort', displayName: 'Effort',
            options: [{ value: 'low' }, { value: 'high' }] }],
            variants: [{ isDefaultNonMax: true, parameters: [{ id: 'reasoning_effort', value: 'high' }] }] },
          { modelId: 'grok-4.5' },
        ] })
      case 'SetSessionModel': return reply({})
      case 'GetSessionTitle':
        assert.equal(headers[':path'], '/grok.agenthost.v1.GrokAgentHostService/GetSessionTitle')
        return reply(await getTitle(params))
      case 'SetSessionTitle':
        row = { ...row, title: params.title }
        push('WatchSessions', { updated: { session: row } })
        return reply({})
      case 'CreateSession':
        row = { sessionId: params.sessionId, workspace: params.sessionOptions }
        return reply({})
      case 'PushAgentHostSessionPermissions': return reply({ accepted: true })
      case 'SetSessionPermissionMode': return reply({})
      case 'ListQueuedTurns': return reply({ turns: queued?.[params.sessionId] ?? queue, queueRevision: 2 })
      case 'RespondToInteraction':
        if (!keepInteractions) push('WatchSessionInteractions', { state: {} })
        return reply({ status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' })
      case 'SendAction':
        queue = [{ turnId: 'queued', action: params.action }]
        row = { ...row, queueRevision: 2 }
        push('WatchSessions', { updated: { session: row } })
        return reply({ turnId: 'queued', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' })
      case 'InterruptTurn': return reply({ interrupted: true })
      case 'ReadSession': return reply(checkpoints?.[params.sessionId] ?? { checkpoint: { conversationState: {} } })
      case 'GetSessionBlobs': {
        if (params.blobIds.length > 64) return reply({ code: 'invalid_argument', message: 'blobIds must be at most 64 per request' })
        if (getBlobs) return reply({ blobs: getBlobs(params.blobIds) })
        // 一轮只有一条用户输入，轮次和消息分别按原生引用取回。
        const data = { 'dA==': 'CgMKAXU=', 'dQ==': 'CgFB', 'ZmlsZQ==': Buffer.from('saved text').toString('base64') }
        return reply({ blobs: params.blobIds.filter(blobId => blobId in data).map(blobId => ({ blobId, data: data[blobId] })) })
      }
      default: return reply({ code: 'unimplemented', message: 'internal-error-not-for-web' })
    }
  })
  const env = { GROK_HOME: dir }
  if (!managed) {
    env.GROK_AGENT_HOST_SOCKET = socket
    server.listen(socket)
    await once(server, 'listening')
  }
  t.after(async () => {
    owner.abort()
    await ctx.fiber.dispose()
    server.close()
    for (const peer of peers) peer.destroy()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = createAcpRuntime([{ id: agentId, name: 'Grok', command: 'grok', connection: 'agent-host', env }],
    owner.signal, { spawn(options) {
      assert.ok(managed, '外部 daemon 不应启动 stdio')
      const { command, args, env } = cli.configuration
      const path = options.env.GROK_AGENT_HOST_SOCKET
      assert.equal(dirname(path), dir)
      server.listen(path)
      return new LocalSubprocessRuntime(ctx).spawn({ ...options, argv: [command, ...args], env })
    } })
  const api = acpRequests(t, runtime.routes, owner)
  if (signedIn) {
    const list = await api.json('sessions', { agentId })
    assert.equal(list.capabilities.agentHost, true)
    assert.deepEqual(list.capabilities.models[0].options.map(item => item.value), ['grok-4.7', 'grok-4.5'])
  }
  return { ...api, push, requests, cli, schedule: runtime.schedule, watches, env }
}
