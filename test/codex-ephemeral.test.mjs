import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { createAuxiliaryStructuredRoute } from '../src/host/codex-ephemeral.mjs'

async function fakeCodex(t, respond) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'eph-'))
  const socketPath = join(dir, 'app.sock')
  const http = createServer()
  const sockets = new WebSocketServer({ server: http })
  const calls = []
  const owner = new AbortController()
  function notify(method, params) {
    for (const client of sockets.clients) client.send(JSON.stringify({ method, params }))
  }
  sockets.on('connection', client => client.on('message', async raw => {
    const { id, method, params } = JSON.parse(raw.toString())
    if (method === 'initialized') return
    if (method !== 'initialize') calls.push({ method, params })
    try {
      const result = method === 'initialize' ? { codexHome: dir } : await respond(method, params, notify)
      client.send(JSON.stringify({ id, result }))
    } catch (error) {
      client.send(JSON.stringify({ id, error: { code: -32602, message: error.message } }))
    }
  }))
  http.listen(socketPath)
  await once(http, 'listening')
  t.after(async () => {
    owner.abort()
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    const closed = once(http, 'close')
    http.close()
    await closed
    await rm(dir, { recursive: true, force: true })
  })
  return { socketPath, signal: owner.signal, calls }
}

function post(route, body) {
  return route.fetch(new Request('http://local/api/codex/auxiliary-structured', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}

test('auxiliary-structured 强制临时只读无工具会话、校验模型档位并解析 JSON', { timeout: 5_000 }, async t => {
  const schema = { type: 'object', properties: { phase: { type: 'string' } }, required: ['phase'], additionalProperties: false }
  const native = await fakeCodex(t, (method, params, notify) => {
    if (method === 'model/list') {
      return { data: [{
        model: 'gpt-6-luna', displayName: 'GPT-6 Luna', defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }],
      }] }
    }
    if (method === 'config/read') return { config: { mcp_servers: { demo: { command: 'x' } } } }
    if (method === 'thread/start') {
      assert.equal(params.ephemeral, true)
      assert.equal(params.permissions, ':read-only')
      assert.equal(params.approvalPolicy, 'never')
      assert.deepEqual(params.config.mcp_servers, { demo: { enabled: false } })
      assert.equal(params.config.web_search, 'disabled')
      return {
        thread: { id: 'ephemeral-1', ephemeral: true },
        sandbox: { type: 'readOnly' }, approvalPolicy: 'never',
        model: params.model, modelProvider: params.modelProvider,
      }
    }
    if (method === 'turn/start') {
      assert.equal(params.effort, 'low')
      assert.deepEqual(params.outputSchema, schema)
      queueMicrotask(() => {
        notify('item/completed', { threadId: 'ephemeral-1', item: { type: 'agentMessage', phase: 'final_answer', text: '{"phase":"delivered"}' } })
        notify('turn/completed', { threadId: 'ephemeral-1', turn: { id: 'turn-1', status: 'completed' } })
      })
      return { turn: { id: 'turn-1' } }
    }
    if (method === 'thread/unsubscribe') return {}
    throw new Error('unexpected ' + method)
  })
  const route = createAuxiliaryStructuredRoute(native.socketPath, native.signal)
  const ok = await post(route, {
    cwd: '/tmp/project', provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low',
    prompt: 'classify', outputSchema: schema,
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), {
    data: { phase: 'delivered' }, provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low',
  })
  assert.ok(native.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'ephemeral-1'))

  const badEffort = await post(route, {
    cwd: '/tmp/project', provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'xhigh',
    prompt: 'classify', outputSchema: schema,
  })
  assert.equal(badEffort.status, 400)
})
