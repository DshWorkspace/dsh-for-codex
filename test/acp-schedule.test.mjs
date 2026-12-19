import assert from 'node:assert/strict'
import test from 'node:test'
import { createAcpSchedule } from '../src/host/acp/schedule.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { fixture, info, sessionId, chunk } from './support/acp-history.mjs'
import { createScheduleDelivery } from '../src/host/schedule-delivery.mjs'
import { scheduleRequests } from '../src/client/native-dsh/schedule-routing.js'

test('ACP 计划先记下出站身份，再按 Agent 回应确认，恢复只读核对且不回退至 Codex', async t => {
  const info = { sessionId: 'same:id', cwd: '/project' }
  const target = 'acp:agent:same:id'
  const pending = { messageId: 'once', targetSessionId: target }
  let stored
  let sends = 0
  let reads = 0
  const state = { status: 'idle', log: [], queue: [] }
  const record = {
    snapshot: state, capabilities: {},
    subscribe(listener) {
      queueMicrotask(() => {
        state.log.push({ kind: 'update', update: { sessionUpdate: 'agent_message_chunk' } })
        listener()
      })
      return () => {}
    },
    async prompt(requestId, content) {
      assert.deepEqual(stored, pending)
      assert.deepEqual(content, [{ type: 'text', text: 'Run' }])
      state.log.push({ kind: 'prompt', requestId })
      state.status = 'running'
      sends++
    },
  }
  const agent = name => {
    if (name !== 'agent') throw new Error('unknown agent')
    return {
      info: id => id === info.sessionId && info,
      session: () => record,
      history: { use: (_record, _signal, work) => work({}), read: async () => { reads++ } },
    }
  }
  const schedule = createAcpSchedule({ agent, ownerSignal: t.signal, files: { references: (_agent, _id, blocks) => blocks } })
  const delivery = createScheduleDelivery(() => assert.fail('不应使用 Codex 队列'), t.signal,
    () => assert.fail('不应请求 Codex'), () => ({ schedule }))
  await delivery.validate(target)
  assert.equal(sends, 0)
  const save = value => { stored = value }
  assert.ok(await delivery.send(target, 'Run', pending, false, save))
  assert.equal(await delivery.outstanding(target, pending.messageId), true)
  state.log.push({ kind: 'done', stopReason: 'end_turn' })
  state.status = 'idle'
  assert.equal(await delivery.outstanding(target, pending.messageId), false)
  assert.ok(await delivery.send(target, 'Run', pending, true, save))
  state.log.length = 0
  await assert.rejects(delivery.send(target, 'Run', pending, true, save), /尚未确认/)
  assert.equal(reads, 1)
  assert.equal(sends, 1)
  assert.deepEqual(stored, pending)
  state.log.push({ kind: 'prompt', requestId: pending.messageId }, { kind: 'done', error: 'busy', rejected: true })
  await assert.rejects(delivery.send(target, 'Run', pending, true, save), /已拒绝/)
  assert.equal(stored, undefined)
  assert.equal(sends, 1)
  info.archived = true
  await assert.rejects(delivery.validate(target), /归档/)
  await assert.rejects(delivery.validate('acp:removed:same:id'), /unknown agent/)
})

test('定时投递仅认同一根轮次的实质响应，跨轮及子任务不能补签回执', async t => {
  const info = { sessionId: 'id', cwd: '/workspace' }
  const target = 'acp:test:id'
  const pending = { messageId: 'scheduled' }
  const snapshot = { status: 'idle', log: [] }
  const agent = () => ({ info: () => info, session: () => ({ snapshot }), history: { read: async () => {} } })
  const schedule = createAcpSchedule({ agent, ownerSignal: t.signal })
  const check = () => schedule.send(target, 'run', pending, true, () => assert.fail('未确认的投递必须保留原标识'))
  const row = (sessionUpdate, fields) => ({ kind: 'update', replay: true, update: { sessionUpdate, ...fields } })
  const user = promptId => row('user_message_chunk', { _meta: { promptId } })
  const start = user('scheduled')
  const reply = row('agent_message_chunk')
  for (const log of [
    [{ kind: 'prompt', requestId: 'scheduled' }, { kind: 'done', stopReason: 'cancelled' }],
    [start, row('turn_completed'), reply],
    [start, row('state_update', { state: 'idle' }), reply],
    [start, user('next'), reply],
    [start, row('tool_call', { childSessionId: 'child' })],
  ]) {
    snapshot.log = log
    await assert.rejects(check(), /尚未确认/)
  }
  snapshot.status = 'running'
  snapshot.log = [start, reply, user('next')]
  assert.ok(await check())
  assert.equal(await schedule.outstanding(target, pending.messageId), false)
})

test('回收已落盘的 ACP 正文后仍能凭同一次定时提交恢复投递回执', async t => {
  const info = { sessionId: 'delivered', cwd: '/workspace' }
  const record = new AcpSession(info, () => {})
  const result = Promise.withResolvers()
  const transport = { signal: t.signal, agent: { request: () => result.promise } }
  record.useNewSession(transport, {}, { loadSession: true })
  await record.prompt('scheduled', [{ type: 'text', text: 'run' }], 'scheduled')
  record.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'accepted' } })
  result.resolve({ stopReason: 'end_turn' })
  await new Promise(resolve => setImmediate(resolve))
  record.detach(transport)
  assert.equal(record.releaseHistory(), true)
  const schedule = createAcpSchedule({ agent: () => ({ info: () => info, session: () => record,
    history: { read: async () => assert.fail('不需要重新启动 Agent') } }), ownerSignal: t.signal })
  assert.ok(await schedule.send('acp:test:delivered', 'run', { messageId: 'scheduled' }, true))
})

test('Grok 恢复投递核对完成后释放无人观察的明细流', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture({ agentHost: true, loadSession: true, sessionCapabilities: { list: {}, close: {} } }, method => {
    if (method === 'session/list') return { sessions: [info] }
    assert.equal(method, 'session/close')
    return {}
  })
  const closed = t.mock.fn()
  f.transport.attach = async () => ({
    live: { start() {}, close: closed, interactions: [], queue: [], tasks: [] },
    log: [{ kind: 'prompt', requestId: 'saved', content: [{ type: 'text', text: 'run' }] },
      { kind: 'update', update: chunk('agent', 'ok') }, { kind: 'done' }],
  })
  const schedule = createAcpSchedule({ agent: () => ({ info: () => info, session: () => f.record, history: f.history }),
    ownerSignal: t.signal })
  await schedule.send('acp:test:' + sessionId, 'run', { messageId: 'saved' }, true, assert.fail)
  assert.equal(f.record.transport, f.transport)
  t.mock.timers.tick(5000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed.mock.callCount(), 1)
  assert.equal(f.record.transport, undefined)
})

test('共存原生任务和外部同名计划分别执行，独立页面清理只影响当前 Agent', async t => {
  const previous = globalThis.__DSH_CODEX_WEB_MODE__
  globalThis.__DSH_CODEX_WEB_MODE__ = { mode: 'aggregate', acpAgents: [{ id: 'first' }, { id: 'second' }] }
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = previous })
  const calls = []
  const ok = value => ({ ok: true, value })
  const plan = (id, sessionId) => ({ id, status: 'ended', target: { kind: 'session', sessionId }, updatedAt: 'today' })
  const external = [plan('task', 'acp:first:same'), plan('two', 'acp:second:same'), plan('three', 'same')]
  const request = async (method, params) => {
    if (method === 'catalog') return ok(external)
    calls.push(['external', method, params])
    if (method === 'create') return ok(plan('created', params.target.sessionId))
    if (method === 'history') return ok({ id: params.id, records: [{ targetSessionId: 'acp:first:same' }] })
    return ok({ id: params.id, deleted: true })
  }
  const native = {
    catalog: async () => ok([plan('task', 'same')]),
    run: async params => { calls.push(['native', 'run', params]); return ok(plan('task', 'same')) },
  }
  const route = scheduleRequests(request, native)
  const catalog = await route('catalog')
  assert.deepEqual(catalog.value.map(item => [item.id, item.target.sessionId]), [
    ['task', 'same'], ['external:task', 'first:same'], ['external:two', 'second:same'], ['external:three', 'codex:same'],
  ])
  await route('run', { id: 'external:task' })
  await route('run', { id: 'task' })
  const target = { kind: 'session', sessionId: 'first:same' }
  const created = await route('create', { target })
  assert.equal(created.value.id, 'external:created')
  assert.equal(created.value.target.sessionId, 'first:same')
  assert.deepEqual(calls.splice(0), [
    ['external', 'run', { id: 'task' }], ['native', 'run', { id: 'task' }],
    ['external', 'create', { target: { kind: 'session', sessionId: 'acp:first:same' } }],
  ])
  assert.equal((await route('edit', { id: 'task', patch: { target } })).ok, false)
  assert.equal((await route('history', { id: 'external:task' })).value.records[0].targetSessionId, 'first:same')
  globalThis.__DSH_CODEX_WEB_MODE__.mode = 'acp:first'
  const single = scheduleRequests(request)
  assert.deepEqual((await single('catalog')).value.map(item => item.id), ['task'])
  assert.equal((await single('deleteInactive')).value.deleted, 1)
  assert.deepEqual(calls.at(-1), ['external', 'edit', { id: 'task', action: 'delete', expectedUpdatedAt: 'today' }])
})

test('Host 仅开放 ACP 时拒绝用任务 ID 或修改目标访问 Codex 计划', async t => {
  const { createCodexScheduleRoute } = await import('../src/host/schedule-for-codex.mjs')
  const tasks = ['acp:first:same', 'same'].map((sessionId, index) => ({
    id: String(index), target: { kind: 'session', sessionId },
  }))
  const schedule = { catalog: async () => tasks, view: async ({ id }) => tasks[Number(id)], run: async ({ id }) => tasks[Number(id)] }
  const route = createCodexScheduleRoute(schedule, new EventTarget(), t.signal, acp => acp)
  const request = (method, params) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }),
  }))
  assert.deepEqual((await (await request('catalog')).json()).value, [tasks[0]])
  assert.equal((await request('run', { id: '1' })).status, 404)
  assert.equal((await request('run', { id: '0' })).status, 200)
  assert.equal((await request('edit', { id: '0', action: 'update', patch: { target: tasks[1].target } })).status, 404)
  assert.equal((await request('deleteInactive')).status, 404)
})
