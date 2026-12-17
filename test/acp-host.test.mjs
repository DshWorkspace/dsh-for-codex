import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createAcpRuntime } from '../src/host/acp/routes.mjs'
import { watchAcpSession } from '../src/client/native-acp/transport.js'

const cwd = process.cwd()
const existingUpdatedAt = '2020-01-02T00:00:00Z'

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
      if (capabilityMode === 'grok') return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } },
        _meta: { grokShell: true, agentVersion: '1.0.96', availableCommands: [{ name: 'compact' }], hostname: secret } }
      if (capabilityMode === 'claude') return { protocolVersion: 1, agentCapabilities: { _meta: { claudeCode: { promptQueueing: true } } },
        _meta: { steering: { supported: true } } }
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities }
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
      if (text === 'ask-user') {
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
      } else if (text === 'approval') {
        await client.notify(methods.client.session.update, { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run fixture tool', status: 'pending',
        } })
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

async function assertProcessExited(pid) {
  const expires = Date.now() + 2_000
  while (true) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return
    }
    assert.ok(Date.now() < expires, '应回收 Agent 进程')
    await delay(10)
  }
}

async function host(t, capabilities = 'full', watchSettings = false) {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join('.runtime', 'acp-host-test-'))
  const file = join(process.cwd(), directory, 'messages.jsonl')
  const secret = 'private-value-that-must-not-appear'
  const owner = new AbortController()
  const ctx = new Context()
  const subprocess = new LocalSubprocessRuntime(ctx)
  const previousCredential = process.env.ACP_FIXTURE_AMBIENT_TOKEN
  process.env.ACP_FIXTURE_AMBIENT_TOKEN = 'synthetic-ambient-value'
  t.after(() => {
    if (previousCredential === undefined) delete process.env.ACP_FIXTURE_AMBIENT_TOKEN
    else process.env.ACP_FIXTURE_AMBIENT_TOKEN = previousCredential
  })
  const configuration = { id: 'fixture', name: 'Fixture Agent', command: process.execPath,
    args: ['--input-type=module', '--eval', `(${fixture.toString()})()`],
    env: { ACP_FIXTURE_LOG: file, ACP_FIXTURE_SECRET: secret, ACP_FIXTURE_CAPABILITIES: capabilities,
      ACP_FIXTURE_UPDATED_AT: existingUpdatedAt },
  }
  let publishSettings
  const subscribe = publish => {
    publishSettings = publish
    return () => { publishSettings = undefined }
  }
  const { routes, drainingAgents } = createAcpRuntime(
    [configuration], owner.signal, subprocess, ...(watchSettings ? [subscribe] : []),
  )
  async function messages() {
    const text = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  t.after(async () => {
    owner.abort()
    try {
      await ctx.fiber.dispose()
      const processes = (await messages()).filter(({ method }) => method === 'spawn').map(({ pid }) => pid)
      for (const pid of processes) await assertProcessExited(pid)
    } finally {
      await rm(directory, { recursive: true })
    }
  })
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
  async function watch(sessionId, agentId = 'fixture', signal = owner.signal) {
    const response = await fetch('watch', { agentId, sessionId, cwd }, { signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    t.after(() => reader.cancel())
    const until = async predicate => {
      while (true) {
        const end = buffer.indexOf('\n\n')
        if (end !== -1) {
          const frame = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (!frame.startsWith('data: ')) continue
          const snapshot = JSON.parse(frame.slice(6))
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
  async function waitForMessage(predicate) {
    const expires = Date.now() + 2_000
    while (true) {
      const match = (await messages()).find(predicate)
      if (match) return match
      assert.ok(Date.now() < expires, '应收到所等的 Agent 事件')
      await delay(10)
    }
  }
  return { action, json, watch, fetch, messages, secret, configuration, waitForMessage, drainingAgents,
    update: configurations => publishSettings?.(configurations),
    allowLoad: () => writeFile(file + '.gate', ''),
    get subscribed() { return publishSettings !== undefined },
    shutdown: () => owner.abort(),
  }
}

const prompt = (sessionId, requestId, text) => ({ action: 'prompt', sessionId, requestId, content: [{ type: 'text', text }] })
const finished = count => state => state.log.filter(entry => entry.kind === 'done').length === count

test('显式读取模型选项只加载已发现的原会话，不发送消息，观察流可核对版本', { timeout: 7000 }, async t => {
  const { action, json, watch, messages } = await host(t)
  await json('sessions', { agentId: 'fixture' })
  await action({ action: 'options', sessionId: 'unknown', cwd }, 404)
  const request = { action: 'options', sessionId: 'existing', cwd }
  const [first, second] = await Promise.all([action(request), action(request)])
  const until = await watch('existing')
  const snapshot = await until(state => state.status === 'idle')
  assert.equal(first.revision, snapshot.revision)
  assert.equal(second.revision, snapshot.revision)
  assert.equal(snapshot.configOptions[0].currentValue, 'low')
  assert.deepEqual((await messages()).filter(row => ['load', 'prompt', 'new', 'config'].includes(row.method))
    .map(row => [row.method, row.sessionId]), [['load', 'existing']])
})

test('ACP 来源实时添加和启用，等价启动配置与名称修改沿用进程', { timeout: 7_000 }, async t => {
  const source = await host(t, 'full', true)
  const { configuration, json, action, messages, update } = source
  const other = { ...configuration, id: 'other', name: 'Other Agent',
    env: { ...configuration.env, ACP_FIXTURE_VARIANT: 'other' } }
  update([{ ...other, enabled: false }, configuration])
  assert.equal((await json('agents')).agents.some(({ id }) => id === 'other'), false)
  await action({ action: 'new', agentId: 'other', cwd }, 404)

  update([other, configuration])
  assert.deepEqual((await json('agents')).agents, [{ id: 'other', name: 'Other Agent' }, { id: 'fixture', name: 'Fixture Agent' }])
  await action({ action: 'new', agentId: 'other', cwd })
  await json('sessions', { agentId: 'fixture' })
  update([other, { ...configuration, name: 'Renamed Agent', enabled: true, args: [...configuration.args],
    env: Object.fromEntries(Object.entries(configuration.env).reverse()) }])
  assert.equal((await json('agents')).agents[1].name, 'Renamed Agent')
  await json('sessions', { agentId: 'fixture' })
  assert.deepEqual((await messages()).filter(event => event.method === 'spawn').map(event => event.variant), ['other', undefined])
  source.shutdown()
  assert.equal(source.subscribed, false)
})

test('正在审批的 ACP 轮次完成后才切换启动配置，回执与其他来源保持可用', { timeout: 7_000 }, async t => {
  const { configuration, json, action, watch, messages, update } = await host(t, 'full', true)
  const other = { ...configuration, id: 'other', name: 'Other Agent',
    env: { ...configuration.env, ACP_FIXTURE_VARIANT: 'other' } }
  update([configuration, other])
  const observed = await watch('existing')
  await observed(state => state.status === 'idle')
  const otherObserved = await watch('existing', 'other')
  await otherObserved(state => state.status === 'idle')
  const input = prompt('existing', 'before-restart', 'approval')
  await action(input)
  const pending = await observed(state => state.permissions.length === 1)
  const [{ requestId }] = pending.permissions

  update([{ ...configuration, args: [...configuration.args, '--', 'latest'],
    env: { ...configuration.env, ACP_FIXTURE_VARIANT: 'updated' } }, other])
  await json('sessions', { agentId: 'fixture' })
  await action({ ...prompt('existing', 'other-input', 'other source'), agentId: 'other' })
  await otherObserved(finished(1))
  assert.equal((await messages()).filter(event => event.method === 'spawn').length, 2)

  const next = prompt('existing', 'after-restart', 'next input')
  const writing = action(next)
  await action({ action: 'permission', sessionId: 'existing', requestId, optionId: 'allow-native' })
  assert.equal((await observed(finished(1))).log.at(-1).stopReason, 'end_turn')
  await writing
  const reopened = await watch('existing')
  const result = await reopened(finished(1))
  assert.deepEqual(result.acceptedRequestIds, [input.requestId, next.requestId])
  assert.equal(result.log.at(-2).update.content.text, 'next input')
  assert.deepEqual(await action(input), { accepted: true })
  const received = await messages()
  assert.deepEqual(received.filter(event => event.method === 'spawn').map(event => event.variant), [undefined, 'other', 'updated'])
  assert.deepEqual(received.filter(event => event.method === 'prompt').map(event => [event.text, event.variant, event.marker]), [
    ['approval', undefined, undefined],
    ['other source', 'other', undefined],
    ['next input', 'updated', 'latest'],
  ])
})

test('原生恢复尚在准备 ACP 提交时保留旧连接，已接收的请求能继续提交', { timeout: 7_000 }, async t => {
  const { configuration, json, action, watch, messages, update, waitForMessage, allowLoad } = await host(t, 'full', true)
  const writing = action({ ...prompt('gated', 'preparing', 'approval'), cwd })
  await waitForMessage(event => event.method === 'load' && event.sessionId === 'gated')
  update([{ ...configuration, env: { ...configuration.env, ACP_FIXTURE_VARIANT: 'updated' } }])
  await json('sessions', { agentId: 'fixture' })
  await allowLoad()
  assert.deepEqual(await writing, { accepted: true })
  const observed = await watch('gated')
  await observed(state => state.permissions.length === 1)
  assert.equal((await messages()).filter(event => event.method === 'spawn').length, 1)
  await action({ action: 'cancel', sessionId: 'gated' })
  assert.equal((await observed(finished(1))).log.at(-1).stopReason, 'cancelled')
  await json('sessions', { agentId: 'fixture' })
  const received = await messages()
  assert.deepEqual(received.filter(event => event.method === 'spawn').map(event => event.variant), [undefined, 'updated'])
  assert.deepEqual(received.filter(event => event.method === 'prompt').map(event => event.variant), [undefined])
})

for (const remove of [false, true]) {
  const operation = remove ? '移除' : '停用'
  test(`${operation} ACP 来源后刷新仍能发现正在审批的轮次，结束后收起来源`, { timeout: 7_000 }, async t => {
    const { configuration, json, fetch, action, watch, messages, update, drainingAgents } = await host(t, 'full', true)
    const browser = new AbortController()
    await json('sessions', { agentId: 'fixture' })
    const observed = await watch('existing', 'fixture', browser.signal)
    await observed(state => state.status === 'idle')
    const input = prompt('existing', 'while-disabling', 'approval')
    await action(input)
    const pending = await observed(state => state.permissions.length === 1)
    const [{ requestId }] = pending.permissions
    const [{ pid }] = await messages()
    update(remove ? [] : [{ ...configuration, name: 'Renamed Agent', enabled: false }])
    assert.deepEqual(await json('agents'), { agents: [] })
    assert.deepEqual(drainingAgents(), [{ id: 'fixture', name: 'Fixture Agent' }])
    browser.abort()
    assert.deepEqual((await json('sessions', { agentId: 'fixture' })).sessions, [pending.info])
    assert.deepEqual((await json('sessions', { agentId: 'fixture', cwd: join(cwd, 'other') })).sessions, [])
    assert.equal((await messages()).filter(event => event.method === 'list').length, 2)
    assert.equal((await fetch('watch', { agentId: 'fixture', sessionId: 'next-page', cwd })).status, 404)
    await action({ action: 'new', cwd }, 404)
    await action(prompt('existing', 'additional', 'extra input'), 404)
    const rejoined = await watch('existing')
    assert.equal((await rejoined(state => state.permissions.length === 1)).permissions[0].requestId, requestId)
    if (remove) await action({ action: 'cancel', sessionId: 'existing' })
    else await action({ action: 'permission', sessionId: 'existing', requestId, optionId: 'allow-native' })
    assert.equal((await rejoined(finished(1))).log.at(-1).stopReason, remove ? 'cancelled' : 'end_turn')
    assert.deepEqual(drainingAgents(), [])
    await assertProcessExited(pid)
    assert.equal((await fetch('sessions', { agentId: 'fixture' })).status, 404)
    assert.equal((await fetch('watch', { agentId: 'fixture', sessionId: 'existing', cwd })).status, 404)
    if (!remove) {
      update([configuration])
      assert.deepEqual(await action(input), { accepted: true })
      assert.equal((await messages()).filter(event => event.method === 'spawn').length, 1)
    }
  })
}

test('停用来源允许审批收尾，已排队的输入重新启用后仍需手动继续', { timeout: 7000 }, async t => {
  const { action, configuration, watch, update, messages } = await host(t, 'full', true)
  const sessionId = 'existing'
  const view = await watch(sessionId)
  await view(state => state.status === 'idle')
  await action(prompt(sessionId, 'first', 'approval'))
  const { permissions: [{ requestId }] } = await view(state => state.permissions.length === 1)
  await action(prompt(sessionId, 'next', 'waiting'))
  update([{ ...configuration, enabled: false }])
  await action({ action: 'permission', sessionId, requestId, optionId: 'allow-native' })
  const ended = await view(finished(1))
  assert.equal(ended.status, 'idle')
  assert.equal(ended.queuePaused, true)
  update([configuration])
  const reopened = await watch(sessionId)
  const paused = await reopened(state => state.status === 'idle')
  assert.deepEqual(paused.queue.map(row => row.requestId), ['next'])
  assert.equal((await messages()).filter(row => row.method === 'prompt').length, 1)
  await action({ action: 'queue', sessionId, change: { kind: 'resume' } })
  await reopened(finished(1))
  assert.deepEqual((await messages()).filter(row => row.method === 'prompt').map(row => row.text), ['approval', 'waiting'])
})

test('无可选能力时保持已建会话可用，配置仅在 Host 持有', { timeout: 7_000 }, async t => {
  const { action, json, watch, messages, secret } = await host(t, 'partial')
  assert.deepEqual(await json('agents'), { agents: [{ id: 'fixture', name: 'Fixture Agent' }] })
  assert.deepEqual(await messages(), [])
  assert.deepEqual(await json('sessions', { agentId: 'fixture' }), { sessions: [], capabilities: {} })
  const beforeCreation = Date.now()
  const { session } = await action({ action: 'new', cwd })
  assert.equal(session.sessionId, 'new-native')
  assert.equal(session.cwd, cwd)
  assert.ok(Date.parse(session.updatedAt) >= beforeCreation)
  assert.deepEqual(await json('sessions', { agentId: 'fixture', cwd }), { sessions: [session], capabilities: {} })
  const until = await watch(session.sessionId)
  await until(state => state.status === 'idle')
  await action(prompt(session.sessionId, 'web-1', 'new prompt'))
  const result = await until(finished(1))
  assert.deepEqual(result.log.map(event => event.kind), ['prompt', 'update', 'done'])
  assert.equal(result.log[1].update.content.text, 'new prompt')
  assert.equal(result.log[1].replay, false)
  assert.equal(result.log[2].stopReason, 'end_turn')
  assert.equal(Date.parse(result.info.updatedAt), result.log.at(-1).time)
  await action(prompt(session.sessionId, 'web-2', 'fail'))
  const failed = await until(finished(2))
  assert.ok(failed.log.at(-1).error)
  assert.equal(JSON.stringify(failed).includes(secret), false)
  const [spawn, ...operations] = await messages()
  assert.deepEqual([spawn.ambientCredential, spawn.explicitCredential], [false, true])
  assert.deepEqual([spawn.method, ...operations.map(event => event.method)], ['spawn', 'initialize', 'new', 'prompt', 'prompt'])
  await action(prompt(session.sessionId, 'web-3', 'disconnect'))
  const lost = await until(state => state.status === 'unavailable')
  assert.match(lost.error, /无法从新连接打开已有会话/)
  assert.equal(await Promise.race([until.closed(), delay(60, false)]), false)
})

test('分页发现并重放原始会话，审批和取消送回同一个 Agent', { timeout: 7_000 }, async t => {
  const { action, json, watch, messages } = await host(t)
  const { sessions, capabilities } = await json('sessions', { agentId: 'fixture' })
  assert.equal(capabilities.loadSession, true)
  assert.deepEqual(sessions.map(row => row.sessionId), ['existing', 'next-page'])
  const until = await watch('existing')
  const opened = await until(state => state.status === 'idle')
  assert.equal(opened.info.title, 'CLI session')
  assert.equal(opened.info.updatedAt, existingUpdatedAt)
  assert.deepEqual(opened.log.map(entry => [entry.kind, entry.replay, entry.update.content.text]), [
    ['update', true, 'previous prompt'], ['update', true, 'previous answer'],
  ])
  await action({ action: 'config', sessionId: 'existing', configId: 'thinking', value: 'high' })
  const configured = await until(state => state.configOptions[0]?.currentValue === 'high')
  assert.equal(configured.configOptions[0].options[0].group, 'levels')
  await action({ action: 'config', sessionId: 'existing', configId: 'trace', value: true })
  const toggled = await until(state => state.configOptions[1]?.currentValue === true)
  assert.equal(toggled.configOptions[0].currentValue, 'high')
  assert.equal(toggled.info.updatedAt, existingUpdatedAt)

  let lastUpdatedAt
  for (const [index, optionId] of ['allow-native', 'reject-native', undefined, undefined].entries()) {
    const input = prompt('existing', `web-${index}`, 'approval')
    const receipts = await Promise.all([action(input), action(input)])
    assert.deepEqual(receipts, [{ accepted: true }, { accepted: true }])
    const pending = await until(state => state.permissions.length === 1)
    assert.equal(Date.parse(pending.info.updatedAt), pending.log.at(-1).time)
    const [{ requestId, options }] = pending.permissions
    assert.deepEqual(options.map(option => option.optionId), ['allow-native', 'reject-native'])
    if (index === 0) await action({ action: 'permission', sessionId: 'existing', requestId, optionId: 'invalid' }, 400)
    if (index === 3) await action({ action: 'cancel', sessionId: 'existing' })
    else await action({ action: 'permission', sessionId: 'existing', requestId, optionId })
    const result = await until(finished(index + 1))
    assert.equal(result.log.at(-1).stopReason, optionId ? 'end_turn' : 'cancelled')
    assert.equal(result.permissions.length, 0)
    assert.equal(Date.parse(result.info.updatedAt), result.log.at(-1).time)
    lastUpdatedAt = result.info.updatedAt
  }
  // SDK 的通知写入断言以 Agent 读到通知为准。轮次结束先于夹具记录时继续等这条记录。
  const deadline = Date.now() + 2_000
  let received = await messages()
  while (!received.some(event => event.method === 'cancel') && Date.now() < deadline) {
    await delay(10)
    received = await messages()
  }
  assert.deepEqual(received.filter(event => event.method === 'list').map(event => event.cursor), [undefined, 'next'])
  assert.deepEqual(received.find(event => event.method === 'load'), { method: 'load', sessionId: 'existing', cwd, mcpServers: [] })
  assert.deepEqual(received.filter(event => event.method === 'config'), [
    { method: 'config', sessionId: 'existing', configId: 'thinking', value: 'high' },
    { method: 'config', sessionId: 'existing', configId: 'trace', value: true, type: 'boolean' },
  ])
  assert.equal(received.filter(event => event.method === 'prompt').length, 4)
  assert.deepEqual(received.filter(event => event.method === 'permission').map(event => event.outcome), [
    { outcome: 'selected', optionId: 'allow-native' }, { outcome: 'selected', optionId: 'reject-native' },
    { outcome: 'cancelled' }, { outcome: 'cancelled' },
  ])
  assert.deepEqual(received.find(event => event.method === 'cancel'), { method: 'cancel', sessionId: 'existing' })
  const refreshed = await json('sessions', { agentId: 'fixture' })
  assert.equal(refreshed.sessions.find(row => row.sessionId === 'existing').updatedAt, lastUpdatedAt)
})

test('增量订阅合并日志和队列变动，大段旧正文只交付一次，旧客户端仍能读取完整快照', { timeout: 7000 }, async t => {
  const { action, fetch, watch } = await host(t)
  const { session: { sessionId } } = await action({ action: 'new', cwd })
  const large = 'a'.repeat(512 * 1024)
  await action(prompt(sessionId, 'large', large))
  const legacy = await watch(sessionId)
  await legacy(finished(1))
  const changes = []
  const frames = []
  const stop = new AbortController()
  t.after(() => stop.abort())
  const open = async (kind, params, signal) => {
    const response = await fetch('watch', params, { signal })
    return new Response(response.body.pipeThrough(new TransformStream({
      transform(chunk, writer) { frames.push(chunk.byteLength); writer.enqueue(chunk) },
    })), { headers: response.headers })
  }
  let wake
  function until(predicate) {
    const waiting = Promise.withResolvers()
    wake = value => { if (predicate(value)) waiting.resolve(value) }
    if (changes.length) wake(changes.at(-1))
    return waiting.promise
  }
  watchAcpSession(open, { agentId: 'fixture', sessionId, cwd }, stop.signal, state => {
    changes.push(state)
    wake?.(state)
  })
  const first = await until(finished(1))
  assert.equal(first.log[0].content[0].text, large)
  await action(prompt(sessionId, 'second', 'approval'))
  const { permissions: [{ requestId }] } = await until(state => state.permissions.length > 0)
  await action(prompt(sessionId, 'queued', 'first draft'))
  await until(state => state.queue.length > 0)
  await action({ action: 'queue', sessionId, itemId: 'queued', change: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } })
  await until(state => state.queue[0]?.content[0].text === 'edited')
  await action({ action: 'permission', sessionId, requestId, optionId: 'allow-native' })
  const final = await until(finished(3))
  assert.deepEqual(final, await legacy(finished(3)))
  assert.ok(frames.slice(1).every(size => size < 8192), String(frames))
})

test('仅有续接能力时使用原始会话 ID，历史保持为空', { timeout: 7_000 }, async t => {
  const { action, json, watch, messages } = await host(t, 'resume')
  const { sessions } = await json('sessions', { agentId: 'fixture' })
  const [{ sessionId }] = sessions
  const until = await watch(sessionId)
  const opened = await until(state => state.status === 'idle')
  assert.deepEqual(opened.log, [])
  await action(prompt(sessionId, 'resume-1', 'next input'))
  const result = await until(finished(1))
  assert.equal(result.log[1].update.content.text, 'next input')
  const received = await messages()
  assert.deepEqual(received.find(event => event.method === 'resume'), { method: 'resume', sessionId, cwd, mcpServers: [] })
  assert.equal(received.some(event => event.method === 'load' || event.method === 'new'), false)
})

test('初次打开的认证错误保留可见状态，无需反复启动 Agent', { timeout: 7_000 }, async t => {
  const { watch, messages, secret } = await host(t, 'auth')
  const until = await watch('existing')
  const failed = await until(state => state.status === 'unavailable')
  assert.match(failed.error, /完成登录/)
  assert.equal(JSON.stringify(failed).includes(secret), false)
  assert.equal(await Promise.race([until.closed(), delay(60, false)]), false)
  assert.deepEqual((await messages()).map(({ method }) => method), ['spawn', 'initialize', 'load'])
})

test('断线保留请求回执，重开只重放 Agent 原生历史', { timeout: 7_000 }, async t => {
  const { action, watch, messages, secret } = await host(t)
  const until = await watch('existing')
  await until(state => state.status === 'idle')
  const input = prompt('existing', 'stable-request', 'disconnect')
  assert.deepEqual(await action(input), { accepted: true })
  const lost = await until(state => state.status === 'unavailable')
  assert.ok(lost.error)
  assert.equal(JSON.stringify(lost).includes(secret), false)
  assert.equal(await Promise.race([until.closed(), delay(1_000, false, { ref: false })]), true)
  assert.deepEqual(await action(input), { accepted: true })

  const reopened = await watch('existing')
  const restored = await reopened(state => state.status === 'idle')
  assert.deepEqual(restored.log.map(entry => entry.update.content.text), ['previous prompt', 'previous answer'])
  assert.deepEqual(restored.acceptedRequestIds, [input.requestId])
  assert.deepEqual(await action(input), { accepted: true })
  assert.deepEqual(await action(prompt('existing', 'fresh-request', 'after reconnect')), { accepted: true })
  const result = await reopened(finished(1))
  assert.equal(result.log.at(-2).update.content.text, 'after reconnect')
  const received = await messages()
  assert.equal(received.filter(event => event.method === 'spawn').length, 2)
  assert.deepEqual(received.filter(event => event.method === 'prompt').map(event => event.text), ['disconnect', 'after reconnect'])
})

test('Grok 在创建时指定审批，切换同时写入两个开关且不伪造确认或投递消息', { timeout: 7000 }, async t => {
  const { action, watch, messages } = await host(t, 'grok')
  const configId = 'grok-approval'
  await action({ action: 'new', cwd, defaults: { [configId]: 'invalid' } }, 400)
  const { session: { sessionId } } = await action({ action: 'new', cwd, defaults: { [configId]: 'auto' } })
  const until = await watch(sessionId)
  const approval = state => state.configOptions.find(item => item.permissionAgent === 'grok')
  const initial = await until(state => approval(state)?.currentValue === 'auto')
  assert.equal(approval(initial).defaultOnly, false)
  const choose = (value, status) => action({ action: 'config', sessionId, configId, value, clientIdentifier: 'injected' }, status)
  await choose('unknown', 400)
  await choose('always-approve')
  await until(state => approval(state)?.currentValue === 'always-approve')
  await choose('ask')
  await until(state => approval(state)?.currentValue === 'ask')
  // 紧接一条有回执的请求，确保子进程已经消费此前所有无回执通知。
  await action({ action: 'config', sessionId, configId: 'thinking', value: 'high' })
  const sent = await messages()
  assert.deepEqual(sent.filter(item => item.method === 'new').map(item => item._meta),
    [{ askUserQuestion: true, autoMode: true, yoloMode: false }])
  assert.deepEqual(sent.filter(item => item.method === 'approval-mode'), ['always-approve', 'ask'].map(value => ({
    method: 'approval-mode', sessionId, clientIdentifier: 'dsh-session-' + sessionId,
    permission_mode: value, yolo_mode: value === 'always-approve', auto_mode: false,
  })))
  assert.equal(sent.some(item => item.method === 'prompt'), false)
})

test('Grok 提前发布命令、原生问答、带图插话和可编辑的待发消息走同一条连接', { timeout: 7000 }, async t => {
  const { action, watch, messages, secret } = await host(t, 'grok')
  const { session: { sessionId } } = await action({ action: 'new', cwd })
  const until = await watch(sessionId)
  const initial = await until(state => state.status === 'idle')
  assert.deepEqual(initial.commands.map(command => command.name), ['goal'])
  assert.equal(JSON.stringify(initial).includes(secret), false)
  await action(prompt(sessionId, 'turn', 'ask-user'))
  const pending = await until(state => state.permissions.length === 1)
  assert.equal(pending.log.at(-1).update.objective, 'answer')
  const [{ requestId, form }] = pending.permissions
  assert.equal(form.fields[0].type, 'array')
  const steering = { ...prompt(sessionId, 'steer-1', '插话'), mode: 'steer' }
  steering.content.push({ type: 'image', mimeType: 'image/png', data: 'YWJj' })
  await Promise.all([action(steering), action(steering)])
  await action(prompt(sessionId, 'later', '初稿'))
  await action({ action: 'queue', sessionId, itemId: 'later', change: { kind: 'edit', content: [{ type: 'text', text: '定稿' }] } })
  await until(state => state.queue[0]?.content[0]?.text === '定稿')
  await action({ action: 'permission', sessionId, requestId, answer: { action: 'accept', content: { q0: ['A', 'B'], note0: '说明' } } })
  const result = await until(finished(2))
  assert.equal(result.queue.length, 0)
  const sent = await messages()
  assert.deepEqual(sent.filter(item => item.method === 'prompt').map(item => item.text), ['ask-user', '定稿'])
  assert.deepEqual(sent.filter(item => item.method === 'steer').map(item => item.content), [steering.content])
  assert.deepEqual(sent.find(item => item.method === 'answered').result, {
    outcome: 'accepted', answers: { 选项: ['A', 'B'] }, annotations: { 选项: { notes: '说明' } },
  })
})

test('Claude 的子会话表单保留原选项并拒绝伪造回答，插话回执不结束主轮次', { timeout: 7000 }, async t => {
  const { action, watch, messages } = await host(t, 'claude')
  const { session: { sessionId } } = await action({ action: 'new', cwd })
  const until = await watch(sessionId)
  await action(prompt(sessionId, 'turn', 'form'))
  const pending = await until(state => state.permissions.length === 1)
  const [{ requestId }] = pending.permissions
  await action({ ...prompt(sessionId, 'follow', '补充'), mode: 'steer' })
  const state = await until(snapshot => snapshot.log.some(entry => entry.kind === 'steer'))
  assert.equal(state.status, 'running')
  await action({ action: 'permission', sessionId, requestId, answer: { action: 'accept', content: { color: 'blue' } } }, 400)
  await action({ action: 'permission', sessionId, requestId, answer: { action: 'accept', content: { color: 'red' } } })
  await until(finished(1))
  const sent = await messages()
  assert.deepEqual(sent.find(item => item.method === 'answered').result, { action: 'accept', content: { color: 'red' } })
  assert.equal(sent.find(item => item.method === 'steer')._meta.steering.idleBehavior, 'promptRequired')
})
