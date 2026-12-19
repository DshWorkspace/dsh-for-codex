import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { acpCapabilities, grokRequest, sessionOptions } from '../src/host/acp/extensions.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { sessionStream } from '../src/host/acp/session-stream.mjs'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { acpQuotaWindows } from '../src/host/subscription-quota-providers.mjs'
import { optionChoices } from '../src/shared/acp-presets.js'

test('握手提取 Grok 模型、档位和命令，过滤机器信息和无关的账户数据', async () => {
  const caps = acpCapabilities({ protocolVersion: 1, _meta: { grokShell: true, hostname: 'private',
    availableCommands: [{ name: 'compact', description: 'Compress' }],
    modelState: { currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7', name: 'Model', _meta: {
      reasoningEffort: 'high', reasoningEfforts: [{ id: 'high', label: 'High' }], token: 'private',
    } }] } } })
  assert.equal(caps.grok, true)
  assert.equal(caps.commands[0].name, 'compact')
  assert.deepEqual(sessionOptions({}, caps).map(o => [o.id, o.currentValue]), [['mode', undefined], ['model', 'grok-4.7'], ['reasoning_effort', 'high']])
  assert.doesNotMatch(JSON.stringify(caps), /private/)
  const replies = [{ result: { sessions: [] } }, { updates: [] }, { error: 'credentials', result: null }]
  const transport = { ready: Promise.resolve(caps), agent: { request: async () => replies.shift() } }
  assert.deepEqual(await grokRequest(transport, 'session/list', {}), { sessions: [] })
  assert.deepEqual(await grokRequest(transport, 'session/updates', {}), { updates: [] })
  await assert.rejects(grokRequest(transport, 'session/delete', {}), error => !error.message.includes('credentials'))
})

test('v2 核心能力和选项保留会话标识，旧模式只补齐缺少的类别', () => {
  const caps = acpCapabilities({ protocolVersion: 2, capabilities: { session: { prompt: { image: {} }, fork: {} } } })
  assert.equal(caps.promptCapabilities.image, true)
  assert.ok(caps.sessionCapabilities.resume)
  const modes = { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }] }
  const option = { type: 'select', configId: 'permission', category: 'mode', currentValue: 'plan', options: [] }
  assert.deepEqual(sessionOptions({ configOptions: [option], modes }, caps).map(item => item.id), ['permission'])
  assert.equal(sessionOptions({ modes }, {}).at(0).currentValue, 'plan')
  assert.deepEqual(acpCapabilities({ protocolVersion: 1 }), {})
})

function openSession(caps, request) {
  const signal = new AbortController().signal
  const record = new AcpSession({ sessionId: 's', cwd: '/project' }, () => {})
  record.useNewSession({ ready: Promise.resolve(caps), signal, agent: { request } }, {}, caps)
  return record
}
const message = text => [{ type: 'text', text }]

test('Grok ACP 过滤握手、分组、回执和更新的模型目录，保留外部选择并拒绝失效默认值', async () => {
  const models = { currentModelId: 'claude', availableModels: [
    { modelId: 'default', name: 'Auto' }, { modelId: 'composer-2.5' },
    { modelId: 'claude', name: 'Grok', _meta: { reasoningEfforts: [{ id: 'max' }], reasoningEffort: 'max' } },
    { modelId: 'grok-4.7' }, { modelId: 'grok-4.6' },
  ] }
  const caps = acpCapabilities({ protocolVersion: 1, _meta: { grokShell: true, modelState: models } })
  const values = options => optionChoices(options.find(item => item.category === 'model')).map(item => item.value)
  assert.deepEqual(values(caps.models), ['grok-4.7', 'grok-4.6'])
  assert.equal(caps.models.length, 1)
  const config = { id: 'engine', category: 'model', type: 'select', currentValue: 'grok-4.7',
    options: [{ group: 'other', options: [{ value: 'composer-2.5' }] },
      { group: 'main', options: [{ value: 'grok-4.7' }, { value: 'default' }] }] }
  const calls = []
  const record = openSession(caps, async (_, params) => {
    calls.push(params)
    return { configOptions: [config] }
  })
  assert.equal(record.snapshot.configOptions.find(item => item.id === 'model').currentValue, 'claude')
  await record.applyDefaults({ model: 'composer-2.5' })
  assert.match(record.snapshot.error, /默认选项/)
  await assert.rejects(record.configure('model', 'default'), { status: 409 })
  await assert.rejects(record.configure('model', 'grok-missing'), { status: 409 })
  assert.deepEqual(calls, [])
  await record.configure('model', 'grok-4.7')
  assert.deepEqual(values(record.snapshot.configOptions), ['grok-4.7'])
  await assert.rejects(record.configure('engine', 'composer-2.5'), { status: 409 })
  record.modelsChanged(models)
  assert.deepEqual(values(record.snapshot.configOptions), ['grok-4.7', 'grok-4.6'])
  assert.equal(record.snapshot.configOptions.find(item => item.id === 'engine').currentValue, 'grok-4.7')
  record.update({ sessionUpdate: 'config_option_update', configOptions: [{ ...config, category: undefined, id: 'model' }] })
  assert.deepEqual(values(record.snapshot.configOptions), ['grok-4.7'])
  assert.deepEqual(calls, [{ sessionId: 's', configId: 'model', value: 'grok-4.7' }])
  for (const other of [{ claude: true }, { antigravity: true }, {}]) {
    assert.deepEqual(values(sessionOptions({ configOptions: [config] }, other)), ['composer-2.5', 'grok-4.7', 'default'])
  }
})

test('Grok 全局目录更新保留会话档位，单独更换模型不继承旧档位', async () => {
  const models = { currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7', _meta: {
    reasoningEffort: 'high', reasoningEfforts: [{ id: 'high' }, { id: 'low' }],
  } }, { modelId: 'grok-4.5' }] }
  const caps = acpCapabilities({ protocolVersion: 1, _meta: { grokShell: true, modelState: models } })
  const record = openSession(caps, async () => ({}))
  const effort = () => record.snapshot.configOptions.find(item => item.category === 'thought_level')
  await record.configure('reasoning_effort', 'low')
  record.modelsChanged({ ...models, currentModelId: 'default' })
  assert.equal(effort().currentValue, 'low')
  record.update({ sessionUpdate: 'model_changed', model_id: 'claude' })
  assert.equal(effort(), undefined)
  record.update({ sessionUpdate: 'model_changed', model_id: 'grok-4.7' })
  record.modelsChanged(models)
  assert.equal(effort().currentValue, 'high')
  await record.configure('model', 'grok-4.5')
  assert.equal(effort(), undefined)
})

test('agy 问答只绑定当前运行的调用，取消或断开后旧请求失效，其他来源保留原表单', async t => {
  const toolCallId = 'ask'
  const start = { sessionUpdate: 'tool_call', name: 'ask_question', toolCallId, status: 'in_progress',
    rawInput: { questions: [{ question: '颜色？', options: ['红', '蓝'] }] } }
  const params = { toolCallId, sessionId: 's', mode: 'form', requestedSchema: { type: 'object', properties: {
    q1: { type: 'string', title: '颜色？', oneOf: [{ const: '11', title: '红' }, { const: '12', title: '蓝' }] },
    q1_other: { type: 'string', title: 'Other' },
  } } }
  for (const antigravity of [false, true]) {
    const record = openSession({ antigravity }, async () => ({}))
    record.update(start)
    const controller = new AbortController()
    const pending = record.requestPermission('elicitation/create', params, controller.signal)
    const [request] = record.snapshot.permissions
    if (antigravity) assert.equal(request.questionToolCallId, toolCallId)
    else assert.equal(request.form.fields[0].name, 'q1')
    controller.abort()
    assert.deepEqual(await pending, { action: 'cancel' })
    assert.throws(() => record.settlePermission(request.requestId), { status: 404 })
    record.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'cancelled' })
    const later = record.requestPermission('elicitation/create', params, t.signal)
    assert.equal(record.snapshot.permissions[0].form.fields.length, 2)
    record.disconnect(new Error('disconnected'))
    assert.deepEqual(await later, { action: 'cancel' })
    assert.deepEqual(record.snapshot.permissions, [])
    assert.ok(!record.snapshot.log.some(entry => entry.answers))
  }
})

test('Grok 只在支持会话隔离的版本发送通知，写入失败和重连不误报策略', async () => {
  const calls = []
  const approval = record => record.snapshot.configOptions.find(option => option.permissionAgent === 'grok')
  for (const agentVersion of [undefined, '1.0.95', 'unknown', '1.0.96', '1.1.0']) {
    const caps = acpCapabilities({ protocolVersion: 1, agentCapabilities: { loadSession: true },
      _meta: { grokShell: true, agentVersion } })
    const record = openSession(caps, async () => ({}))
    const transport = record.transport
    transport.agent.notify = async (method, params) => calls.push({ method, params })
    const { id } = approval(record)
    assert.equal(approval(record).currentValue, undefined)
    if (agentVersion !== '1.0.96' && agentVersion !== '1.1.0') {
      assert.equal(approval(record).defaultOnly, true)
      await assert.rejects(record.configure(id, 'always-approve'), { status: 409 })
      assert.equal(calls.length, 0)
      continue
    }
    await record.configure(id, 'auto')
    assert.deepEqual(calls.at(-1).params, { sessionId: 's', clientIdentifier: 'dsh-session-s',
      yolo_mode: false, auto_mode: true, permission_mode: 'auto' })
    record.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
    record.modelsChanged({ currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'New' }] })
    assert.equal(approval(record).currentValue, 'auto')
    transport.agent.notify = async () => { throw new Error('disconnected') }
    await assert.rejects(record.configure(id, 'ask'), /disconnected/)
    assert.equal(approval(record).currentValue, 'auto')
    record.disconnect(new Error('closed'))
    assert.equal(approval(record), undefined)
    await record.open({ ...transport, agent: { request: async (_, params) => {
      assert.deepEqual(params._meta, { askUserQuestion: true })
      return {}
    } } })
    assert.equal(approval(record).currentValue, undefined)
  }
})

test('自定义 Agent 的明确权限与工作模式分开，默认值和写入只使用原生选项', async () => {
  const calls = []
  const record = openSession({}, async (method, params) => { calls.push([method, params]); return {} })
  record.update({ sessionUpdate: 'config_option_update', configOptions: [
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'plan', options: [{ value: 'plan' }] },
    { id: 'access', category: 'permission', type: 'select', currentValue: 'ask',
      options: [{ value: 'ask' }, { value: 'bypassPermissions' }] },
  ] })
  assert.deepEqual(record.snapshot.configOptions.map(item => item.permissionAgent), [undefined, 'acp'])
  await record.applyDefaults({ access: 'bypassPermissions' })
  assert.deepEqual(calls, [['session/set_config_option', { sessionId: 's', configId: 'access', value: 'bypassPermissions' }]])
  assert.equal(record.snapshot.configOptions[0].currentValue, 'plan')
  await assert.rejects(record.configure('access', 'auto'), { status: 409 })
})

test('仅已知 Agent 的原生模式进入权限菜单，更新目录后拒绝过期选择并沿用会话审批', async () => {
  const mode = { id: 'access', category: 'mode', type: 'select', currentValue: 'default',
    options: [{ group: 'permissions', options: [{ value: 'default' }, { value: 'auto' }] }] }
  const configOptions = [mode]
  assert.equal(sessionOptions({ configOptions: [{ ...mode, permissionAgent: 'claude' }] }, {})[0].permissionAgent, undefined)
  assert.equal(sessionOptions({ configOptions }, { antigravity: true })[0].permissionAgent, 'antigravity')
  const sent = []
  const record = openSession({ claude: true }, async (method, params) => {
    sent.push([method, params])
    record.update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' })
    return {}
  })
  record.update({ sessionUpdate: 'config_option_update', configOptions })
  const answer = record.requestPermission('session/request_permission', {
    toolCall: { toolCallId: 'existing' }, options: [{ optionId: 'deny', name: '拒绝', kind: 'reject_once' }],
  }, record.transport.signal)
  await record.applyDefaults({ access: 'auto' })
  assert.deepEqual(sent, [['session/set_config_option', { sessionId: 's', configId: 'access', value: 'auto' }]])
  assert.equal(record.snapshot.configOptions[0].currentValue, 'default')
  record.update({ sessionUpdate: 'config_option_update', configOptions: [{ ...mode, options: [{ value: 'default' }] }] })
  assert.equal(record.snapshot.configOptions[0].permissionAgent, 'claude')
  await assert.rejects(record.configure('access', 'auto'), { status: 409 })
  assert.equal(sent.length, 1)
  record.settlePermission(record.snapshot.permissions[0].requestId, 'deny')
  assert.deepEqual(await answer, { outcome: { outcome: 'selected', optionId: 'deny' } })
})

test('ACP 根轮结束只撤销本轮审批，旧信号和重复回执不会撤销新审批', async t => {
  const record = openSession({ v2: true }, async () => ({}))
  await record.prompt('first', message('one'))
  const root = new AbortController()
  const request = (sessionId, signal) => record.requestPermission('session/request_permission', {
    sessionId, toolCall: { toolCallId: 'same' }, options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }],
  }, signal)
  const first = request('s', root.signal)
  const child = request('child', t.signal)
  const [expired, retained] = record.snapshot.permissions
  record.update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
  assert.deepEqual(await first, { outcome: { outcome: 'cancelled' } })
  await record.prompt('second', message('two'))
  const second = request('s', t.signal)
  const [, fresh] = record.snapshot.permissions
  root.abort()
  assert.throws(() => record.settlePermission(expired.requestId, 'allow'), { status: 404 })
  assert.throws(() => record.settlePermission(fresh.requestId, 'wrong'), { status: 400 })
  assert.deepEqual(record.snapshot.permissions, [retained, fresh])
  record.settlePermission(fresh.requestId, 'allow')
  assert.deepEqual(await second, { outcome: { outcome: 'selected', optionId: 'allow' } })
  record.disconnect(new Error('closed'))
  assert.deepEqual(await child, { outcome: { outcome: 'cancelled' } })
  assert.equal(record.busy, false)
})

test('v2 接收回执和子会话 idle 均不推进队列，子会话审批跨越根轮次', async () => {
  const calls = []
  const record = openSession({ v2: true }, async (method, params) => { calls.push([method, params]); return {} })
  await record.prompt('first', message('one'))
  await record.prompt('second', message('two'))
  record.update({ sessionUpdate: 'state_update', state: 'idle', childSessionId: 'child' })
  await nextTick()
  assert.equal(record.running, true)
  assert.equal(calls.length, 1)
  const pending = record.requestPermission('session/request_permission', {
    sessionId: 'child', title: '执行工具', subject: { type: 'tool_call', toolCall: { toolCallId: 'id', rawInput: { path: 'path' } } },
    options: [{ optionId: 'no', name: '拒绝', kind: 'reject_once' }],
  }, record.transport.signal)
  record.update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
  assert.deepEqual(calls.map(([, params]) => params.idempotencyKey), ['first', 'second'])
  const [request] = record.snapshot.permissions
  assert.equal(request.toolCall.rawInput.path, 'path')
  assert.equal(request.permission.title, '执行工具')
  record.settlePermission(request.requestId, 'no')
  assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'no' } })
})

test('Claude 另一写入者明确拒绝时释放连接，恢复历史不丢待确认正文且不自动重发', async () => {
  let count = 0
  const record = openSession({ claude: true }, async () => {
    count++
    throw Object.assign(new Error('secret'), { data: { reason: 'thread_active_writer' } })
  })
  const previous = record.transport
  await record.prompt('sent', message('instruction'))
  await nextTick()
  assert.equal(record.transport, undefined)
  assert.ok(record.snapshot.log.at(-1).rejected)
  record.applyHistory(previous, [])
  assert.equal(record.snapshot.queuePaused, true)
  assert.deepEqual(record.snapshot.queue[0].content, message('instruction'))
  assert.equal(record.snapshot.acceptedRequestIds.length, 0)
  assert.equal(record.info.firstPromptId, undefined)
  assert.equal(count, 1)
})

test('ACP 首条消息区分 Host 排队、Agent 已接收和明确拒绝', async () => {
  for (const v2 of [true, false]) {
    const ack = Promise.withResolvers()
    const record = openSession({ v2 }, () => ack.promise)
    await record.prompt('first', message('hello'))
    assert.equal(record.info.firstPromptId, undefined)
    if (v2) ack.resolve({})
    else record.update({ sessionUpdate: 'agent_message_chunk', content: message('reply')[0] })
    await nextTick()
    assert.equal(record.info.firstPromptId, 'first')
    if (!v2) ack.resolve({ stopReason: 'end_turn' })
  }
})

test('Grok ACP 和 agy 只在出队时取本轮配置，插话和后续设置不修改历史', async () => {
  for (const caps of [{ grok: true }, { antigravity: true }]) {
    const first = Promise.withResolvers()
    const record = openSession(caps, async (method, params) => {
      assert.equal(method, 'session/prompt')
      record.update({ sessionUpdate: 'agent_message_chunk', content: message('answer')[0] })
      return params.prompt[0].text === 'first' ? first.promise : { stopReason: 'end_turn' }
    })
    function select(model, effort, mode) {
      const configOptions = Object.entries({ model, thought_level: effort, mode })
        .map(([category, currentValue]) => ({ category, id: category, currentValue, type: 'select', options: [] }))
      record.update({ sessionUpdate: 'config_option_update', configOptions })
    }
    select('grok-4.5', 'low', 'plan')
    await record.prompt('a', message('first'))
    await record.prompt('b', message('second'))
    if (caps.antigravity) await record.prompt('c', message('steer'), 'steer')
    select('grok-4.7', 'high', 'auto')
    first.resolve({ stopReason: 'end_turn' })
    await nextTick()
    select('other', 'low', 'manual')
    const mode = caps.antigravity ? 'permissionMode' : 'workMode'
    assert.deepEqual([...acpProjections(record.snapshot).codexTurnEnvironments.values()], [
      { cwd: '/project', model: 'grok-4.5', effort: 'low', [mode]: 'plan', trigger: 'user' },
      { cwd: '/project', model: 'grok-4.7', effort: 'high', [mode]: 'auto', trigger: 'queue' },
    ])
  }
})

test('agy 运行中第二个 prompt 的响应不会截断当前轮次，模式写回使用原生 modeId', async () => {
  const first = Promise.withResolvers()
  const sent = []
  const record = openSession({ antigravity: true }, async (method, params) => {
    sent.push([method, params])
    if (method === 'session/set_mode') return {}
    return params.prompt[0].text === 'first' ? first.promise : { stopReason: 'end_turn' }
  })
  record.useNewSession(record.transport, { modes: { currentModeId: 'default', availableModes: [{ id: 'plan', name: 'Plan' }] } }, record.capabilities)
  await record.configure('mode', 'plan')
  assert.deepEqual(sent[0], ['session/set_mode', { sessionId: 's', modeId: 'plan' }])
  await record.prompt('a', message('first'))
  await record.prompt('b', message('steer'), 'steer')
  await nextTick()
  assert.equal(record.running, true)
  assert.equal(sent[2][1].prompt[0].text, 'steer')
  first.resolve({ stopReason: 'end_turn' })
  await nextTick()
  assert.deepEqual(record.snapshot.log.map(item => item.kind), ['prompt', 'steer', 'done'])
})

test('重放 v2 全量消息替换同 ID 增量，文件差异和任务投影复用 DSH 结构', () => {
  const log = [
    { sessionUpdate: 'user_message', messageId: 'a', content: message('edit') },
    { sessionUpdate: 'agent_message_chunk', messageId: 'b', content: message('partial')[0] },
    { sessionUpdate: 'agent_message', messageId: 'b', content: message('final') },
    { sessionUpdate: 'tool_call_update', toolCallId: 'edit', title: 'Edit', content: [
      { type: 'diff', path: 'a', oldText: '1', newText: '2' },
    ] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' },
    { sessionUpdate: 'plan_update', plan: { planId: 'p', type: 'items', entries: [{ content: 'work', status: 'in_progress' }] } },
    { sessionUpdate: 'usage_update', used: 256, size: 8192 },
    { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
  ].map((update, time) => ({ kind: 'update', replay: true, time, update }))
  const events = projectAcpEvents(log, 'idle', 'provider', new Map(), '/project').map(row => row.event)
  assert.deepEqual(events.find(event => event.type === 'assistant/message').data.message.content, message('final'))
  assert.deepEqual(events.find(event => event.type === 'tool/result').data.meta.diffs,
    [{ path: '/project/a', oldText: '1', newText: '2' }])
  const result = acpProjections({ log })
  assert.deepEqual(result.todos, [{ content: 'work', status: 'in_progress' }])
  assert.deepEqual(result.contextPressure, { pressureTokens: 256, contextWindow: 8192 })
  assert.equal(acpQuotaWindows({ pools: [{ poolId: 'plan', meters: [{ meterId: 'five_hour', window: 'PT5H', usedPercent: 12 }] }] })[0].remaining, 88)
})

test('插话回执到达前换成排队重试，同一请求只投递一次，正文变化拒绝复用', async () => {
  const steering = Promise.withResolvers()
  const calls = []
  const record = openSession({ steering: true }, (method, { prompt }) => {
    calls.push([method, prompt[0].text])
    return method === '_session/steering' ? steering.promise : new Promise(() => {})
  })
  const content = message('补充')
  await record.prompt('now', message('开始'))
  const first = record.prompt('follow', content, 'steer')
  const retry = record.prompt('follow', content, 'queue')
  await assert.rejects(record.prompt('follow', message('其他')), { status: 409 })
  steering.resolve({ outcome: 'accepted' })
  await Promise.all([first, retry])
  record.update({ sessionUpdate: 'state_update', state: 'idle' })
  assert.deepEqual(calls, [['session/prompt', '开始'], ['_session/steering', '补充']])
  assert.equal(record.snapshot.log.filter(entry => entry.requestId === 'follow').length, 1)
})

test('原轮次结束后才收到插话成功回执，旧订阅和重放都只在原轮显示一次', async t => {
  for (const caps of [{ grok: true }, { steering: true }]) {
    const steering = Promise.withResolvers()
    const record = openSession(caps, method => method === 'session/prompt' ? new Promise(() => {}) : steering.promise)
    await record.prompt('original', message('开始'))
    const content = message('补充')
    if (!caps.grok) await record.prompt('follow', content)
    const pending = caps.grok ? record.prompt('follow', content, 'steer') : record.changeQueue('follow', { kind: 'steer' })
    if (caps.grok) record.update({ sessionUpdate: 'interjection', interjectionId: 'follow', text: '补充' })
    await record.prompt('next', message('下一轮'), 'scheduled')
    record.update({ sessionUpdate: 'state_update', state: 'idle' })
    const reader = sessionStream(record, t.signal, () => {}, true).body.getReader()
    const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1])
    const initial = await read()
    assert.equal(initial.log.at(-1).requestId, 'next')
    steering.resolve({ outcome: 'accepted' })
    await pending
    const corrected = await read()
    await reader.cancel()
    // 插入点在已交付前缀内，不能将修订当成下一轮的新消息追加。
    assert.equal(corrected.baseRevision, undefined)
    for (const log of [corrected.log, record.snapshot.log]) {
      const events = projectAcpEvents(log, 'running', 'test').map(row => row.event)
      assert.deepEqual(events.flatMap(({ type, data }) => type === 'turn/end' ? ['结束']
        : type === 'user/message' ? [data.content[0].text] : []), ['开始', '补充', '结束', '下一轮'])
      assert.equal(log.filter(item => item.requestId === 'follow').length, 1)
    }
    record.update({ sessionUpdate: 'agent_message_chunk', content: message('完成')[0] })
    record.update({ sessionUpdate: 'state_update', state: 'idle' })
    assert.equal(record.scheduledResult('next'), 'done')
  }
})

test('同一位置发起的多条插话晚于结算时仍按回执顺序显示，重放替换后不插回旧内容', async () => {
  const replies = new Map(['a', 'b', 'c'].map(id => [id, Promise.withResolvers()]))
  const record = openSession({ steering: true }, (method, { prompt }) =>
    method === '_session/steering' ? replies.get(prompt[0].text).promise : new Promise(() => {}))
  await record.prompt('first', message('开始'))
  const sends = [...replies.keys()].map(id => record.prompt(id, message(id), 'steer'))
  record.update({ sessionUpdate: 'state_update', state: 'idle' })
  for (const id of ['a', 'b']) {
    replies.get(id).resolve({ outcome: 'accepted' })
    await sends.shift()
  }
  assert.deepEqual(record.snapshot.log.filter(entry => entry.kind === 'steer').map(entry => entry.requestId), ['a', 'b'])
  record.applyHistory(record.transport, [])
  replies.get('c').resolve({ outcome: 'accepted' })
  await sends[0]
  assert.deepEqual(record.snapshot.log, [])
  assert.ok(record.receipt('c', message('c')))
})

test('原轮次结束后插话失败，观察者能看到恢复到暂停队列的条目', async () => {
  const steering = Promise.withResolvers()
  const record = openSession({ steering: true }, method =>
    method === '_session/steering' ? steering.promise : new Promise(() => {}))
  await record.prompt('now', message('开始'))
  await record.prompt('next', message('补充'))
  let received
  const release = record.subscribe(() => { received = record.snapshot })
  const changing = record.changeQueue('next', { kind: 'steer' })
  record.update({ sessionUpdate: 'state_update', state: 'idle' })
  const idle = received
  steering.resolve({ outcome: 'promptRequired' })
  await assert.rejects(changing, { status: 409 })
  release()
  assert.ok(received.revision > idle.revision)
  assert.equal(received.queuePaused, true)
  assert.deepEqual(received.queue.map(item => item.requestId), ['next'])
})

test('Grok 运行中依据原生变更刷新模式和模型，文件插话被拒绝后保留原稿', async () => {
  const calls = []
  const caps = { grok: true }
  const record = openSession(caps, (method, params) => {
    calls.push([method, params])
    return new Promise(() => {})
  })
  record.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
  record.modelsChanged({ currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'New' }] })
  assert.equal(record.snapshot.configOptions.find(option => option.category === 'mode').currentValue, 'plan')
  await record.prompt('now', message('start'))
  const file = { type: 'resource_link', uri: 'file:///fixture/a.txt', name: 'a.txt' }
  await record.prompt('next', [file])
  await assert.rejects(record.changeQueue('next', { kind: 'steer' }), /排队/)
  assert.deepEqual(record.snapshot.queue[0].content, [file])
  assert.deepEqual(calls.map(([method]) => method), ['session/prompt'])
})

test('Grok 旧版本的待发项不能覆盖另一端的更新，最新版本仍使用原生 ID', async () => {
  const calls = []
  const record = openSession({ grok: true }, () => assert.fail('队列通过通知提交'))
  record.transport.agent.notify = (method, params) => calls.push([method, params])
  function show(version, text) {
    record.update({ sessionUpdate: 'queue_changed', entries: [{ id: 'item:1', version, text }] })
    return acpProjections(record.snapshot).inbox['next-turn'][0].id
  }
  const old = show(0, 'first')
  const latest = show(1, 'updated')
  const edit = { kind: 'edit', content: message('draft') }
  for (const change of [edit, { kind: 'remove' }, { kind: 'steer' }]) {
    await assert.rejects(record.changeQueue(old, change), { status: 409 })
  }
  await record.changeQueue(latest, edit)
  assert.deepEqual(calls, [['_x.ai/queue/edit', { sessionId: 's', id: 'item:1', expectedVersion: 1, newText: 'draft' }]])
})

test('v2 默认模型变动后按新的档位菜单选择强度，并保留 Agent 的布尔类型', async () => {
  const calls = []
  const options = value => [
    { type: 'select', configId: 'model', category: 'model', currentValue: value, options: [{ value: 'fast' }] },
    { type: 'select', configId: 'power', category: 'thought_level', options: [{ value: value === 'fast' ? 'light' : 'deep' }] },
    { type: 'boolean', configId: 'flag', currentValue: false },
  ]
  const record = openSession({ v2: true }, async (_, params) => {
    calls.push(params)
    return { configOptions: options('fast') }
  })
  record.update({ sessionUpdate: 'config_option_update', configOptions: options('base') })
  await record.applyDefaults({ model: 'fast', power: 'light' })
  await record.configure('flag', true)
  assert.deepEqual(calls.map(({ configId, value, type }) => [configId, value, type]), [
    ['model', 'fast', 'id'], ['power', 'light', 'id'], ['flag', true, 'boolean'],
  ])
})
