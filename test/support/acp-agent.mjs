import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const cwd = process.cwd()
export const existingUpdatedAt = '2020-01-02T00:00:00Z'

// 夹具从真正的 ACP SDK Agent 启动。跨进程日志核对浏览器重试是否重复发送了原生请求。
async function fixture() {
  const { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } = await import('@agentclientprotocol/sdk')
  const { appendFileSync, existsSync } = await import('node:fs')
  const { Writable, Readable } = await import('node:stream')
  const { ACP_FIXTURE_LOG: file, ACP_FIXTURE_CAPABILITIES: capabilityMode, ACP_FIXTURE_SECRET: secret,
    ACP_FIXTURE_VARIANT: variant, ACP_FIXTURE_UPDATED_AT: existingUpdatedAt } = process.env
  const marker = process.argv[1]
  const record = (method, params = {}) => appendFileSync(file,
    JSON.stringify({ method, ...params, ...(variant && { variant }), ...(marker && { marker }) }) + '\n')
  record('spawn', { pid: process.pid, ambientCredential: Object.hasOwn(process.env, 'ACP_FIXTURE_AMBIENT_TOKEN'),
    explicitCredential: secret === 'private-value-that-must-not-appear' })
  let thinking = 'low'
  let trace = false
  const configOptions = () => [{
    id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: thinking,
    options: [{ group: 'levels', name: 'Levels', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
  }, {
    id: 'trace', name: 'Trace', type: 'boolean', currentValue: trace,
  }]
  const reply = (client, sessionId, sessionUpdate, text) => client.notify(methods.client.session.update, {
    sessionId, update: { sessionUpdate, content: { type: 'text', text } },
  })
  const permissions = [
    { optionId: 'allow-native', name: 'Allow', kind: 'allow_once' },
    { optionId: 'reject-native', name: 'Reject', kind: 'reject_once' },
  ]
  const cancelled = new Set()
  const app = agent()
    .onRequest(methods.agent.initialize, ({ params }) => {
      record('initialize', params)
      const agentCapabilities = capabilityMode === 'partial' ? {}
        : { ...(capabilityMode !== 'resume' && { loadSession: true }), sessionCapabilities: { list: {}, resume: {} } }
      if (capabilityMode === 'quota') agentCapabilities.quota = {}
      if (capabilityMode === 'grok') return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } },
        _meta: { grokShell: true, agentVersion: '1.0.96', availableCommands: [{ name: 'compact' }], hostname: secret } }
      if (capabilityMode === 'antigravity') return { protocolVersion: 1,
        agentCapabilities: { ...agentCapabilities, _meta: { antigravity: {} } } }
      if (capabilityMode === 'claude') return { protocolVersion: 1, agentCapabilities: { _meta: { claudeCode: { promptQueueing: true } } },
        _meta: { steering: { supported: true } } }
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities }
    })
    .onRequest('quota/status', value => value, async ({ client }) => {
      record('quota')
      const status = usedPercent => ({ pools: [{ poolId: 'plan', meters: [
        { meterId: 'week', window: 'P7D', usedPercent }, { meterId: 'spend', usedPercent: 80 },
      ] }], secret })
      // 查询回执落后于连接上刚发布的状态。
      await client.notify('quota/status_update', status(75))
      return status(5)
    })
    .onRequest(methods.agent.session.list, ({ params }) => {
      record('list', params)
      if (capabilityMode === 'partial') throw new Error(secret)
      return params.cursor ? {
        sessions: [{ sessionId: 'next-page', cwd: params.cwd ?? process.cwd() }],
      } : {
        sessions: [{ sessionId: 'existing', cwd: params.cwd ?? process.cwd(), title: 'CLI session', updatedAt: existingUpdatedAt }],
        nextCursor: 'next',
      }
    })
    .onRequest(methods.agent.session.new, async ({ params, client }) => {
      record('new', params)
      if (capabilityMode === 'grok') await client.notify(methods.client.session.update, {
        sessionId: 'new-native', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal' }] },
      })
      return { sessionId: 'new-native', configOptions: configOptions() }
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      record('load', params)
      if (capabilityMode === 'auth') throw RequestError.authRequired(undefined, secret)
      if (capabilityMode !== 'full') throw new Error(secret)
      if (params.sessionId === 'gated') {
        while (!existsSync(file + '.gate')) await new Promise(resolve => setTimeout(resolve, 10))
      }
      await reply(client, params.sessionId, 'user_message_chunk', 'previous prompt')
      await reply(client, params.sessionId, 'agent_message_chunk', 'previous answer')
      return { configOptions: configOptions() }
    })
    .onRequest(methods.agent.session.resume, ({ params }) => {
      record('resume', params)
      return { configOptions: configOptions() }
    })
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      record('config', params)
      if (params.configId === 'thinking') thinking = params.value
      else trace = params.value
      return { configOptions: configOptions() }
    })
    .onRequest('_x.ai/interject', value => value, ({ params }) => {
      record('steer', params)
      return { result: { status: 'queued' } }
    })
    .onRequest('_session/steering', value => value, ({ params }) => {
      record('steer', params)
      return { outcome: 'injected' }
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const { sessionId, prompt } = params
      const text = prompt[0].text
      record('prompt', { sessionId, text })
      if (text === 'disconnect') {
        process.stderr.write(secret)
        process.exit(5)
      }
      if (text === 'fail') throw new Error(secret)
      if (text === 'retry-then-empty') {
        await reply(client, sessionId, 'agent_message_chunk', '\n⚠ Model produced invalid output.\n')
        while (!existsSync(file + '.gate')) await new Promise(resolve => setTimeout(resolve, 10))
        await reply(client, sessionId, 'agent_message_chunk', '\n')
      } else if (text === 'background') {
        const state = state => client.notify('session/update', {
          sessionId, update: { sessionUpdate: 'subagent_update', sessionId: 'worker', state: { state } },
        })
        await state('running')
        const timer = setInterval(() => {
          if (existsSync(file + '.gate')) {
            clearInterval(timer)
            void state('completed')
          }
        }, 20)
      } else if (text === 'ask-user') {
        await client.notify('_x.ai/session/update', { sessionId, update: { sessionUpdate: 'goal_updated', objective: 'answer' } })
        const result = await client.request('_x.ai/ask_user_question', { sessionId, toolCallId: 'ask', mode: 'plan',
          questions: [{ question: '选项', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] })
        record('answered', { result })
      } else if (text === 'form') {
        await client.notify('session/update', { sessionId, update: { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } } })
        const result = await client.request('elicitation/create', { mode: 'form', message: '选择', sessionId: 'child',
          requestedSchema: { type: 'object', properties: {
            color: { type: 'string', oneOf: [{ const: 'red', title: 'Red', description: 'first' }] },
          }, required: ['color'] } })
        record('answered', { result })
      } else if (text === 'approval' || text === 'offline-tool') {
        await client.notify(methods.client.session.update, { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run fixture tool', status: 'pending',
        } })
        if (text === 'offline-tool') {
          record('tool-start')
          while (!existsSync(file + '.gate')) await new Promise(resolve => setTimeout(resolve, 10))
          await reply(client, sessionId, 'agent_message_chunk', 'offline output')
          record('tool-finish')
        }
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: 'tool-1', title: 'Run fixture tool' }, options: permissions,
        })
        record('permission', { sessionId, outcome })
        if (cancelled.delete(sessionId) || outcome.outcome === 'cancelled') return { stopReason: 'cancelled' }
        await reply(client, sessionId, 'agent_message_chunk', outcome.optionId)
      } else {
        await reply(client, sessionId, 'agent_message_chunk', text)
      }
      return { stopReason: 'end_turn' }
    })
    .onNotification('_x.ai/yolo_mode_changed', value => value, ({ params }) => record('approval-mode', params))
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      cancelled.add(params.sessionId)
      record('cancel', params)
    })
  await app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))).closed
}

export async function assertProcessExited(pid, timeout = 2_000) {
  const expires = Date.now() + timeout
  while (true) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return
    }
    assert.ok(Date.now() < expires, '应回收 Agent 进程')
    await delay(10)
  }
}

export function fixtureAgent(file, capabilities = 'full') {
  const secret = 'private-value-that-must-not-appear'
  const configuration = { id: 'fixture', name: 'Fixture Agent', command: process.execPath,
    args: ['--input-type=module', '--eval', `(${fixture.toString()})()`],
    env: { ACP_FIXTURE_LOG: file, ACP_FIXTURE_SECRET: secret, ACP_FIXTURE_CAPABILITIES: capabilities,
      ACP_FIXTURE_UPDATED_AT: existingUpdatedAt },
  }
  async function messages() {
    const text = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  async function waitForMessage(predicate) {
    const expires = Date.now() + 2_000
    while (true) {
      const match = (await messages()).find(predicate)
      if (match) return match
      assert.ok(Date.now() < expires, '应收到所等的 Agent 事件')
      await delay(10)
    }
  }
  return { configuration, secret, messages, waitForMessage }
}

export function acpRequests(t, routes, owner) {
  async function fetch(path, search, options) {
    const route = routes.find(route => route.path === '/api/acp/' + path)
    const url = new URL(route.path, 'http://localhost')
    url.search = new URLSearchParams(search).toString()
    return route.fetch(new Request(url, options))
  }
  async function json(path, search) {
    const response = await fetch(path, search)
    assert.equal(response.status, 200)
    return response.json()
  }
  async function action(input, status = 200) {
    const response = await fetch('action', {}, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'fixture', ...input }) })
    assert.equal(response.status, status)
    return response.json()
  }
  async function watch(sessionId, agentId = 'fixture', signal = owner.signal, delta = false, directory = cwd) {
    const response = await fetch('watch', { agentId, sessionId, cwd: directory, ...(delta && { delta: 1 }) }, { signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    t.after(() => reader.cancel().catch(() => {}))
    const until = async (predicate = () => true) => {
      while (true) {
        const end = buffer.indexOf('\n\n')
        if (end !== -1) {
          const frame = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const data = frame.split('\n').find(line => line.startsWith('data: '))
          if (!data) continue
          const snapshot = JSON.parse(data.slice(6))
          if (delta) assert.equal(frame.startsWith('event: delta\n'), snapshot.baseRevision !== undefined)
          if (predicate(snapshot)) return snapshot
        } else {
          const { done, value } = await reader.read()
          assert.equal(done, false, '会话流关闭前应收到所等的状态')
          buffer += value
        }
      }
    }
    until.closed = async () => (await reader.read()).done
    return until
  }
  return { action, json, watch, fetch }
}

export const prompt = (sessionId, requestId, text) => ({ action: 'prompt', sessionId, requestId, content: [{ type: 'text', text }] })
export const finished = count => state => state.log.filter(entry => entry.kind === 'done').length === count
