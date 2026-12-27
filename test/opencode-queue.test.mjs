import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { attachOpenCode } from '../src/host/acp/opencode/live.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { prompt } from './support/acp-agent.mjs'
import { setupOpenCode } from './support/opencode.mjs'

const command = process.env.DSH_OPENCODE_TEST_BIN

test('OpenCode 撤回早于 HTTP 受理时不再挂起投递，别端已运行时拒绝恢复旧队列', async t => {
  const sessionID = 'ses_queue'
  const cwd = '/project'
  const record = new AcpSession({ sessionId: sessionID, cwd }, () => {})
  const inbox = []
  const active = {}
  const empty = { list: () => ({ data: [] }) }
  const client = {
    model: empty, agent: empty, skill: empty, command: empty,
    message: { list: () => ({ data: [], cursor: {} }) }, permission: { list: () => [] },
    session: {
      get: () => ({ id: sessionID, location: { directory: cwd }, time: { updated: 1 }, model: { id: 'probe' } }),
      active: () => active, form: { list: () => [] },
      inbox: { list: () => inbox, update: assert.fail },
      prompt({ id }) {
        const item = { id, sessionID, type: 'user', delivery: 'queue', payload: { text: 'first' } }
        const data = { sessionID, inboxID: id, item }
        record.nativeSession.receive({ type: 'session.inbox.enqueued', data })
        record.nativeSession.receive({ type: 'session.inbox.cancelled', data })
        return item
      },
    },
  }
  await record.open({ signal: t.signal, ready: { opencode: true, loadSession: true },
    attach: () => attachOpenCode(record, client, t.signal).open() })
  await record.prompt('first', [{ type: 'text', text: 'first' }])
  assert.equal(record.scheduledResult('first'), undefined)
  assert.equal(record.busy, false)

  const item = { id: 'msg_second', type: 'user', delivery: 'queue', payload: { text: 'second' } }
  inbox.push(item)
  const ready = Promise.withResolvers()
  const stop = record.subscribe(() => { if (record.snapshot.queue.length) ready.resolve() })
  record.nativeSession.receive({ type: 'session.inbox.enqueued', data: { sessionID, inboxID: item.id, item } })
  await ready.promise
  stop()
  assert.equal(record.snapshot.queuePaused, true)
  active[sessionID] = { type: 'running' }
  await assert.rejects(record.changeQueue(item.id, { kind: 'resume' }), { status: 409 })
  delete active[sessionID]
  await assert.rejects(record.changeQueue('msg_replaced', { kind: 'resume' }), { status: 409 })
})

test('OpenCode 停止后保留待发项，重连与追加输入不自行启动，继续队列沿用原生 ID 和顺序',
  { skip: !command, timeout: 30_000 }, async t => {
    const fixture = await setupOpenCode(t, command)
    const api = await fixture.open()
    const peer = await fixture.peer()
    const { session: { sessionId } } = await api.action({ action: 'new', cwd: fixture.cwd, defaults: { model: 'test-local/probe' } })
    const native = { sessionID: sessionId }
    const watch = await api.observe(sessionId)
    await watch(state => state.status === 'idle')
    fixture.pause()
    await api.action(prompt(sessionId, randomUUID(), 'main'))
    await watch(state => state.status === 'running' && state.log.some(entry => entry.update?.content?.text === 'native'))
    const first = prompt(sessionId, randomUUID(), 'first')
    const second = prompt(sessionId, randomUUID(), 'second')
    await api.action(first)
    await api.action(second)
    const queued = await watch(state => state.queue.length === 2)
    const [head, next] = queued.queue
    const resume = { action: 'queue', sessionId, itemId: head.itemId, change: { kind: 'resume' } }
    await api.action(resume, 409)
    await api.action({ action: 'queue', sessionId, itemId: head.itemId, change: { kind: 'steer' } })
    const steering = await watch(state => state.queue[0]?.delivery === 'steer')
    const inbox = acpProjections(steering).inbox
    assert.deepEqual(inbox['next-step'].map(item => item.id), [head.itemId])
    assert.deepEqual(inbox['next-turn'].map(item => item.id), [next.itemId])
    await api.action({ action: 'cancel', sessionId })
    const paused = await watch(state => state.status === 'idle' && state.queuePaused)
    assert.deepEqual(acpProjections(paused).inbox['next-turn'].map(item => item.id), [head.itemId, next.itemId])
    fixture.resume()
    await fixture.stopHost()
    const host = await fixture.open()
    const observe = await host.observe(sessionId)
    await observe(state => state.status === 'idle' && state.queuePaused && state.queue.length === 2)
    await host.action({ action: 'manage', sessionId, input: { operation: 'compact' } }, 409)
    await host.action(prompt(sessionId, randomUUID(), 'third'))
    const waiting = await observe(state => state.queuePaused && state.queue.length === 3)
    assert.equal((await peer.session.active())[sessionId], undefined)
    assert.equal((await peer.session.get(native)).outcome, 'interrupted')
    await host.action(resume)
    await observe(state => state.status === 'idle' && !state.queuePaused && !state.queue.length && state.log.at(-1)?.stopReason === 'end_turn')
    const messages = (await peer.message.list({ ...native, order: 'asc' })).data.filter(item => item.type === 'user')
    assert.deepEqual(messages.map(item => item.text), ['main', 'first', 'second', 'third'])
    assert.deepEqual(messages.slice(1).map(item => item.id), waiting.queue.map(row => row.itemId))
  })
