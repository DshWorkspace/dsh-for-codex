import assert from 'node:assert/strict'
import { createServer } from 'node:http2'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createAcpRuntime } from '../src/host/acp/routes.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { toolUpdate } from '../src/host/acp/grok/projection.mjs'
import { acpRequests, prompt } from './support/acp-agent.mjs'

const cwd = process.cwd()
const id = 'existing'
const agentId = 'fixture'

// 真实 HTTP/2 和 Connect 帧。刻意拆开长度字段，并在同一个数据块放入同 eventId 的快照与运行通知。
function frame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

async function setup(t) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(cwd, '.runtime', 'native-'))
  const socket = join(dir, 'grok.sock')
  const owner = new AbortController()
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
        const data = Buffer.concat([frame({ eventId: '3', conversationState: {} }),
          frame({ eventId: '3', turnStarted: { turnId: 'external' } }),
          frame({ eventId: '4', interactionUpdate: { userMessageAppended: { userMessage: { text: 'terminal', messageId: 'user-1' } } } }),
          frame({ eventId: '5', interactionUpdate: { textDelta: { text: '第一段' } } })])
        stream.write(data.subarray(0, 2))
        stream.write(data.subarray(2))
      } else push(method, { snapshot: method === 'WatchSessions' ? { sessions: [row] } : {} })
      return
    }
    switch (method) {
      case 'GetDaemonInfo': return reply({ processPid: process.pid, apiSchemaRevision: '1', capabilities: ['agent_host_read_session.v1'] })
      case 'RegisterAgentHostClient': return reply({})
      case 'ListSessions': return reply({ sessions: [row] })
      case 'ListModels': return reply({ models: [{ modelId: 'model-a' }] })
      case 'ListQueuedTurns': return reply({ turns: queue, queueRevision: 2 })
      case 'RespondToInteraction':
        push('WatchSessionInteractions', { state: {} })
        return reply({ status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' })
      case 'SendAction':
        queue = [{ turnId: 'queued', action: params.action }]
        row = { ...row, queueRevision: 2 }
        push('WatchSessions', { updated: { session: row } })
        return reply({ turnId: 'queued', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' })
      case 'InterruptTurn': return reply({ interrupted: true })
      case 'ReadSession': return reply({ checkpoint: { conversationState: {} } })
      default: return reply({ code: 'unimplemented', message: 'internal-error-not-for-web' })
    }
  })
  server.listen(socket)
  await once(server, 'listening')
  t.after(async () => {
    owner.abort()
    server.close()
    for (const peer of peers) peer.destroy()
    await rm(dir, { recursive: true, force: true })
  })
  const runtime = createAcpRuntime([{ id: agentId, name: 'Grok', command: 'grok', connection: 'agent-host',
    env: { GROK_HOME: dir, GROK_AGENT_HOST_SOCKET: socket } }], owner.signal, { spawn: () => assert.fail('不应启动 stdio') })
  const api = acpRequests(t, runtime.routes, owner)
  const list = await api.json('sessions', { agentId })
  assert.equal(list.capabilities.agentHost, true)
  return { ...api, push, requests }
}

test('原生附着保留共用事件编号的状态及消息，两处观察只订阅一次，按原轮次停止', { timeout: 8000 }, async t => {
  const { watch, action, requests, push } = await setup(t)
  const a = await watch(id)
  const b = await watch(id)
  const first = await a(v => v.log.some(entry => entry.update?.content?.text === '第一段'))
  assert.equal(first.status, 'running')
  assert.equal(acpHistoryTurns(first.log)[0].content[0].text, 'terminal')
  push('AttachSession', { eventId: '6', interactionUpdate: { textDelta: { text: '第二段' } } })
  const next = await b(v => v.log.some(entry => entry.update?.content?.text === '第二段'))
  assert.equal(acpHistoryTurns(next.log).length, 1)
  assert.equal(requests.filter(req => req.method === 'AttachSession').length, 1)
  await action({ action: 'cancel', sessionId: id })
  assert.deepEqual(requests.find(req => req.method === 'InterruptTurn').params, { sessionId: id, turnId: 'external' })
  assert.equal(requests.some(req => req.method === 'PushAgentHostSessionPermissions'), false)
})

test('Grok 原生队列投递去重，审批跟随另一端的撤销，过期队列版本不能写入', { timeout: 8000 }, async t => {
  const { watch, action, requests, push } = await setup(t)
  const next = await watch(id)
  await next(v => v.status === 'running' && v.log.length >= 3)
  await action(prompt(id, 'web', 'next'))
  await action(prompt(id, 'web', 'next'))
  const queued = await next(state => state.queue.length === 1)
  assert.equal(queued.queue[0].requestId, 'web')
  assert.equal(requests.filter(req => req.method === 'SendAction').length, 1)
  await action({ action: 'queue', sessionId: id, itemId: '["queued",1]', change: { kind: 'remove' } }, 409)
  const card = { interactionId: 'pending', turnId: 'external', execApproval: { toolCallId: 'task',
    operation: { shell: { command: 'echo ok' } } } }
  push('WatchSessionInteractions', { state: { interactions: [card] } })
  const pending = await next(state => state.permissions.length)
  assert.equal(pending.permissions[0].requestId, 'pending')
  await action({ action: 'permission', sessionId: id, requestId: 'pending', optionId: 'unknown' }, 400)
  await action({ action: 'permission', sessionId: id, requestId: 'pending', optionId: 'deny' })
  await next(state => !state.permissions.length)
  assert.deepEqual(requests.find(req => req.method === 'RespondToInteraction').params,
    { interactionId: 'pending', sessionId: id, execApproval: { approved: false } })
  push('WatchSessionInteractions', { state: { interactions: [{ ...card, interactionId: 'other' }] } })
  await next(state => state.permissions.length)
  push('WatchSessionInteractions', { state: {} })
  await next(state => !state.permissions.length)
  await action({ action: 'permission', sessionId: id, requestId: 'other', optionId: 'allow' }, 409)
  assert.equal(requests.filter(req => req.method === 'RespondToInteraction').length, 1)
})

test('Grok 更新计划按原生条目合并，其他来源的工具结果不替换已有计划', () => {
  const entry = (todos, merge) => ({ kind: 'update', update: toolUpdate({ toolCallId: randomUUID(),
    updateTodosToolCall: { args: { todos, merge } } }, true) })
  const log = [entry([{ id: 'a', content: 'A', status: 'TODO_STATUS_PENDING' },
    { id: 'b', content: 'B', status: 'TODO_STATUS_IN_PROGRESS' }], false),
  entry([{ id: 'a', content: 'A', status: 3 }], true)]
  assert.deepEqual(acpProjections({ capabilities: { agentHost: true }, log }).todos,
    [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }])
  assert.equal(acpProjections({ log }).todos, undefined)
})
