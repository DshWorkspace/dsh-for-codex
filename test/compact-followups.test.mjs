import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { createHistoryRoutes } from '../src/host/history.mjs'
import { codexTaskToolsServerName } from '../src/host/codex-task-tools-config.mjs'
import { nativeRpc } from './support/codex-rpc.mjs'

const text = { type: 'text', text: '继续执行\n并验证结果', text_elements: [] }
const image = { type: 'image', url: 'data:image/png;base64,AQID' }
const command = { action: 'compact', clientUserMessageId: 'follow', input: [text, image] }
const compact = { type: 'contextCompaction', id: 'item' }

async function fixture(t) {
  const thread = { id: 'main', status: { type: 'idle' } }
  const turns = [{ id: 'first', status: 'completed', items: [{ type: 'userMessage', id: 'first-input' }] }]
  const queue = []
  let runs = 0
  let onAdd
  const { socketPath, calls } = await nativeRpc(t, (method, params) => {
    switch (method) {
      case 'thread/read': return { thread }
      case 'thread/list': return { data: [] }
      case 'thread/resume': thread.status.type = 'idle'; return { thread }
      case 'mcpServerStatus/list': return { data: [{ name: codexTaskToolsServerName, runtimeStatus: 'connected', tools: { read_thread: {} } }] }
      case 'thread/turns/list': return { data: turns.slice(0, params.limit) }
      case 'thread/queue/list': return { data: queue }
      case 'thread/compact/start':
        turns.unshift({ id: 'compact-' + ++runs, items: [], status: 'inProgress' })
        thread.status.type = 'active'
        return {}
      case 'thread/queue/add': {
        if (onAdd) return onAdd(params)
        const item = { ...params, id: 'queued' }
        queue.push(item)
        return { queuedSubmission: item }
      }
      case 'thread/queue/start': {
        const item = queue.shift()
        turns.unshift({ id: 'next', status: 'inProgress', items: [{ type: 'userMessage', clientId: item.clientUserMessageId }] })
        thread.status.type = 'active'
        return { turn: turns[0] }
      }
      default: throw new Error(method)
    }
  })
  let owner, route
  function restart() {
    owner?.abort()
    owner = new AbortController()
    route = createHistoryRoutes(socketPath, owner.signal, dirname(socketPath)).find(r => r.path.endsWith('/command-action'))
  }
  restart()
  t.after(() => owner.abort())
  async function send(fields = command, status = 200) {
    const res = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId: thread.id, ...fields }) }))
    const body = await res.json()
    assert.equal(res.status, status, JSON.stringify(body))
    return body.followup
  }
  const check = () => send({ action: 'compact-status' })
  const wait = phase => t.waitFor(async () => {
    const followup = await check()
    assert.equal(followup?.phase, phase, JSON.stringify(followup))
  }, { timeout: 6000 })
  const writes = () => calls.filter(c => c.method === 'thread/queue/add')
  const manage = (action, status) => send({ action: 'compact-' + action, clientUserMessageId: 'follow' }, status)
  function finish(status = 'completed', items = [compact]) {
    thread.status.type = status === 'failed' ? 'systemError' : 'idle'
    Object.assign(turns[0], { status, items })
  }
  return { thread, turns, queue, calls, restart, send, manage, check, wait, writes, finish, runs: () => runs, onAdd(fn) { onAdd = fn } }
}

test('续作引用其他会话时，冷恢复就在压缩前启用读取工具，引用只进入下一条用户消息', async t => {
  const f = await fixture(t)
  f.thread.status.type = 'notLoaded'
  const reference = '请查看 [@执行者](thread://worker)'
  await f.send({ ...command, input: [{ type: 'text', text: reference }] })
  await f.wait('compacting')
  assert.ok(f.calls.find(c => c.method === 'thread/resume').params.config['mcp_servers.' + codexTaskToolsServerName])
  assert.deepEqual(f.calls.find(c => c.method === 'thread/compact/start').params, { threadId: 'main' })
  f.finish()
  await f.wait(undefined)
  const [part] = f.writes()[0].params.input
  assert.ok(part.text.endsWith(reference))
  assert.equal(part.text_elements[0].placeholder, '@执行者')
})

test('冷会话压缩后发送，Host 重启后只投递一次并保留多行输入和图片', async t => {
  const f = await fixture(t)
  f.thread.status.type = 'notLoaded'
  const pending = await f.send()
  assert.equal(pending.text, text.text)
  assert.equal(pending.images, 1)
  await f.wait('compacting')
  await f.send()
  await f.send({ ...command, input: [{ type: 'text', text: '另一条消息' }] }, 409)
  await f.send({ ...command, clientUserMessageId: 'other' }, 409)
  assert.equal(f.writes().length, 0)
  f.finish()
  f.restart()
  await f.wait(undefined)
  assert.equal(f.runs(), 1)
  assert.deepEqual(f.writes().map(c => c.params), [{ threadId: 'main', input: [text, image], clientUserMessageId: 'follow' }])
})

test('等原轮次成功后再压缩，原轮次中出现自动压缩不会提前发送', async t => {
  const f = await fixture(t)
  f.thread.status.type = 'active'
  f.turns[0].status = 'inProgress'
  await f.send({ ...command, expectedTurnId: 'other' }, 409)
  await f.send({ ...command, expectedTurnId: 'first' })
  await f.wait('waiting')
  assert.equal(f.runs(), 0)
  f.finish('completed', [...f.turns[0].items, compact, { type: 'agentMessage' }])
  await f.wait('compacting')
  assert.equal(f.writes().length, 0)
  f.finish()
  await f.wait(undefined)
  assert.equal(f.runs(), 1)
  assert.equal(f.writes().length, 1)
})

for (const change of ['failed', 'interrupted', 'mixed', 'takeover', 'queue', 'error']) {
  test('压缩结果不可用时保留输入，不入队：' + change, async t => {
    const f = await fixture(t)
    await f.send()
    await f.wait('compacting')
    f.finish(['failed', 'interrupted'].includes(change) ? change : 'completed')
    if (change === 'mixed') f.turns[0].items = [compact, { type: 'userMessage' }]
    if (change === 'takeover') f.turns.unshift({ id: 'new', status: 'completed', items: [compact] })
    if (change === 'queue') f.queue.push({ id: 'manual' })
    if (change === 'error') f.turns[0].error = { message: 'failed' }
    await f.wait('failed')
    assert.equal(f.writes().length, 0)
    assert.equal((await f.check()).text, text.text)
    if (change === 'interrupted' || change === 'failed') {
      await f.manage('retry')
      await f.wait('compacting')
      assert.equal(f.runs(), 2)
      f.finish()
      await f.wait(undefined)
      assert.equal(f.writes().length, 1)
    } else {
      await f.manage('cancel')
      assert.equal(await f.check(), null)
    }
  })
}

test('等待期间用户插话或原任务中断，不启动压缩', async t => {
  const f = await fixture(t)
  for (const status of ['interrupted', 'completed']) {
    f.thread.status.type = 'active'
    f.turns[0].status = 'inProgress'
    await f.send()
    f.finish(status, [...f.turns[0].items, { type: 'userMessage', id: 'steer' }])
    await f.wait('failed')
    await f.manage('cancel')
  }
  assert.equal(f.runs(), 0)
})

test('已有队列时拒绝登记，取消只撤销本次发送，不停止原生压缩', async t => {
  const f = await fixture(t)
  f.queue.push({ id: 'queued' })
  await f.send(command, 409)
  f.queue.pop()
  await f.send({ ...command, input: [{ type: 'file', receiptId: 'invalid' }] }, 400)
  await f.send()
  await f.wait('compacting')
  await f.send({ action: 'compact-cancel', clientUserMessageId: 'stale' }, 409)
  await f.manage('cancel')
  assert.equal(f.thread.status.type, 'active')
  f.finish()
  f.restart()
  assert.equal(await f.check(), null)
  assert.equal(f.writes().length, 0)
})

test('消息明确被拒收时，重试沿用已成功的压缩', async t => {
  const f = await fixture(t)
  f.onAdd(() => { throw new Error('rejected') })
  await f.send()
  await f.wait('compacting')
  f.finish()
  await f.wait('failed')
  f.onAdd(undefined)
  await f.manage('retry')
  await f.wait(undefined)
  assert.equal(f.runs(), 1)
  assert.equal(f.writes().length, 2)
})

test('入队回执不明时重启或重试只能查证，不重复发送', async t => {
  const f = await fixture(t)
  f.onAdd(() => ({}))
  await f.send()
  await f.wait('compacting')
  f.finish()
  await f.wait('uncertain')
  f.restart()
  assert.equal((await f.manage('retry')).phase, 'uncertain')
  f.turns.unshift({ id: 'next', status: 'completed', items: [{ type: 'userMessage', clientId: 'follow' }] })
  assert.equal(await f.manage('retry'), null)
  assert.equal(f.writes().length, 1)
})
