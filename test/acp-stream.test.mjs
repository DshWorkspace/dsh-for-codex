import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpSession } from '../src/host/acp/session.mjs'
import { sessionStream } from '../src/host/acp/session-stream.mjs'
import { watchAcpSession } from '../src/client/native-acp/transport.js'
import { observeTerminal } from '../src/client/native-acp/content.js'
import { createAcpTurnIndex, acpHistoryTurns } from '../src/shared/acp-history.js'
import { fixture } from './support/acp-history.mjs'

const output = (data, terminalId = 'term') => ({ sessionUpdate: 'terminal_update', terminalId, output: { data } })
const appendOutput = data => ({ sessionUpdate: 'terminal_output_chunk', terminalId: 'term', data })
const terminalBytes = log => log.reduce((sum, { update }) => sum + (update?.output?.data ?? update?.data ?? '').length, 0)

test('终端替换快照释放旧字节，快速订阅继续增量交付，重连保留退出状态和最后的分片', async t => {
  const session = new AcpSession({ sessionId: 'a', cwd: '/work' }, () => {})
  session.useNewSession({ signal: t.signal }, {}, { v2: true })
  session.update({ ...output('b2xk'), command: 'example', capabilities: { cancel: {} } })
  const reader = sessionStream(session, t.signal, () => {}, true).body.getReader()
  const read = async reader => JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1])
  const first = await read(reader)
  const inputs = [appendOutput('IQ=='), output('b3RoZXI=', 'other'), { ...output('Y2hpbGQ='), childSessionId: 'child' }]
  for (let i = 1; i <= 64; i++) inputs.push(output(Buffer.alloc(i * 1024, 97).toString('base64')))
  inputs.push(appendOutput('IQ=='), { sessionUpdate: 'terminal_update', terminalId: 'term', exitStatus: { exitCode: 3 } })
  for (const [index, update] of inputs.entries()) {
    session.update(update)
    const patch = await read(reader)
    assert.equal(patch.from, index + 1)
    assert.deepEqual(patch.log.map(row => row.update), [update])
  }
  await reader.cancel()
  assert.equal(first.log[0].update.output.data, 'b2xk')
  const latest = Buffer.alloc(64 * 1024, 97).toString('base64')
  assert.equal(terminalBytes(session.snapshot.log), latest.length + 4 + 8 + 8)
  const fresh = sessionStream(session, t.signal, () => {}, true).body.getReader()
  const snapshot = await read(fresh)
  await fresh.cancel()
  assert.ok(JSON.stringify(snapshot).length < 110000)
  assert.equal(snapshot.log.length, inputs.length + 1)
  assert.equal(snapshot.log[0].update.command, 'example')
  assert.deepEqual(snapshot.log[0].update.capabilities, { cancel: {} })
  const terminals = new Map()
  for (const { update } of snapshot.log) if (!update.childSessionId) observeTerminal(terminals, update)
  assert.equal(terminals.get('term').output, 'a'.repeat(64 * 1024) + '!')
  assert.equal(terminals.get('term').exitCode, 3)
  assert.equal(terminals.get('other').output, 'other')
})

test('浏览器接收连续终端替换时保留已发布快照，空快照也清空此前的输出', async t => {
  const session = new AcpSession({ sessionId: 'a', cwd: '/work' }, () => {})
  const seen = []
  const updates = [output('YQ=='), appendOutput('Yg=='), output(''), appendOutput('Yw==')]
  const done = Promise.withResolvers()
  watchAcpSession(async (_, query, signal) => sessionStream(session, signal, () => {}, true), {}, t.signal, (value, _, from) => {
    seen.push([value.log, from])
    if (value.log.length === updates.length) done.resolve()
    else session.update(updates[value.log.length])
  }, done.reject)
  await done.promise
  assert.deepEqual(seen.map(([log, from]) => [terminalBytes(log), from]), [[0, 0], [4, 0], [8, 1], [0, 2], [4, 3]])
})

test('ACP 只读重放与增量历史都只保留仍有效的终端输出', async t => {
  const f = fixture({ sessionRead: true }, (method, { replayFrom }, emit) => {
    if (replayFrom.type === 'start') {
      emit(output('YQ=='))
      emit(output('Yg=='))
    } else emit(output('Yw=='))
    emit(appendOutput('IQ=='))
    return { cursorId: 'cursor' }
  })
  await f.history.read(f.record, t.signal)
  assert.equal(terminalBytes(f.record.snapshot.log), 8)
  await f.history.read(f.record, t.signal)
  assert.equal(terminalBytes(f.record.snapshot.log), 8)
  assert.equal(f.record.snapshot.log.at(-2).update.output.data, 'Yw==')
})

test('插话回执插入旧轮次后，替换快照仍只释放原终端的字节', async t => {
  const session = new AcpSession({ sessionId: 'a', cwd: '/work' }, () => {})
  const steering = Promise.withResolvers()
  const agent = { request: method => method === '_session/steering' ? steering.promise : new Promise(() => {}) }
  session.useNewSession({ signal: t.signal, agent }, {}, { steering: true })
  const content = [{ type: 'text', text: 'hello' }]
  await session.prompt('first', content)
  const pending = session.prompt('second', content, 'steer')
  session.update(output('YQ==', 'other'))
  session.update(output('Yg=='))
  session.update({ sessionUpdate: 'state_update', state: 'idle' })
  steering.resolve({ outcome: 'accepted' })
  await pending
  session.update(output('Yw=='))
  const updates = session.snapshot.log.map(entry => entry.update).filter(update => update?.output)
  assert.deepEqual(updates, [output('YQ==', 'other'), output('Yw==')])
})

test('Grok 落盘后只补原生锚点，旧订阅仍得到完整历史，慢读者不丢位置', { timeout: 4000 }, async t => {
  const session = new AcpSession({ sessionId: 'a', cwd: '/workspace' }, () => {})
  const caps = { agentHost: true }
  session.capabilities = caps
  session.nativeInputs = new Map()
  const content = [{ type: 'text', text: 'a'.repeat(1024 * 1024) }]
  session.applyHistory({ signal: t.signal }, [
    { kind: 'prompt', requestId: 'first', nativeTurn: 'first-turn', content }, { kind: 'done' },
    { kind: 'prompt', requestId: 'next', nativeTurn: 'live', content: [] }, { kind: 'done' },
  ])
  const initial = Promise.withResolvers()
  const applied = Promise.withResolvers()
  const index = createAcpTurnIndex()
  let bytes
  watchAcpSession(async (_, query, signal) => {
    const response = sessionStream(session, signal, () => {}, true, query.get('anchors') === '1')
    return new Response(response.body.pipeThrough(new TransformStream({
      transform(chunk, sink) { bytes = chunk.length; sink.enqueue(chunk) },
    })), { headers: response.headers })
  }, { sessionId: 'a' }, t.signal, (snapshot, signal, from) => {
    const turns = index(snapshot.log, from, caps)
    if (snapshot.log[2].before) applied.resolve({ snapshot, turns, from })
    else initial.resolve(snapshot)
  }, applied.reject)
  const first = await initial.promise
  const old = sessionStream(session, t.signal, () => {}, true, false).body.getReader()
  const slow = sessionStream(session, t.signal, () => {}, true, true).body.getReader()
  await old.read()
  session.nativeAnchor({ requestId: 'next', before: 'saved', nativeTurn: 'stored' })
  const { snapshot, turns, from } = await applied.promise
  t.diagnostic('锚点帧字节数 ' + bytes)
  assert.ok(bytes < 512)
  assert.equal(from, 4)
  assert.equal(first.log[2].before, undefined)
  assert.equal(first.log[0], snapshot.log[0])
  assert.deepEqual(turns, acpHistoryTurns(session.snapshot.log, caps))
  assert.deepEqual(turns[0].fork, { baseHistoryBlobId: 'saved' })
  assert.deepEqual(turns[1].rewind, { cursorId: 'saved' })
  assert.deepEqual(turns[1].fork, { throughTurnId: 'stored' })
  const read = async reader => JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1])
  assert.equal((await read(old)).log[2].before, 'saved')
  session.nativeEntry({ kind: 'prompt', requestId: 'third', content: [], time: 1000 })
  await slow.read()
  const patch = await read(slow)
  assert.equal(patch.anchor.index, 2)
  assert.equal(patch.log[0].requestId, 'third')
  await old.cancel()
  await slow.cancel()
})

test('agy 长轮次只发送变化后缀，客户端能合并迟到的计量和移除失效轮次', { timeout: 4000 }, async t => {
  const controller = new AbortController()
  t.after(() => controller.abort())
  const rows = Array.from({ length: 250 }, (_, step) => ({ step, usage: { inputTokens: step, outputTokens: 10 } }))
  let notify, bytes = 0
  const session = { revision: 1, snapshot: { revision: 1, log: ['message'], agyCalls: { 1: rows, 2: [{ step: 251 }] } },
    subscribe(listener) { notify = listener; return () => {} } }
  const ready = Promise.withResolvers()
  const delta = Promise.withResolvers()
  const open = async () => {
    const stream = sessionStream(session, controller.signal, () => {}, true)
    return new Response(stream.body.pipeThrough(new TransformStream({
      transform(chunk, sink) { bytes = chunk.length; sink.enqueue(chunk) },
    })), { headers: stream.headers })
  }
  watchAcpSession(open, {}, controller.signal, snapshot => {
    if (snapshot.revision === 1) ready.resolve(snapshot)
    else delta.resolve(snapshot)
  }, delta.reject)
  const first = await ready.promise
  assert.ok(bytes > 10000)
  const next = { 1: [...rows.slice(0, -1), { ...rows.at(-1), messagePosition: 1 }, { step: 250 }] }
  session.snapshot = { revision: ++session.revision, log: session.snapshot.log, agyCalls: next }
  notify()
  const updated = await delta.promise
  assert.ok(bytes < 512)
  assert.deepEqual(updated.agyCalls, next)
  assert.equal(first.agyCalls[1][0], updated.agyCalls[1][0])
  assert.equal(first.agyCalls[1].length, 250)
})

test('长历史追加只交付增量，回退替换后重建窗口，引用正文始终不出站', async t => {
  const session = new AcpSession({ sessionId: 'a', cwd: '/workspace' }, () => {})
  const transport = { signal: t.signal }
  const content = [{ type: 'text', text: 'a'.repeat(1024 * 1024) },
    { type: 'resource', resource: { uri: 'dsh-session:private', text: 'embedded' } }]
  session.applyHistory(transport, [{ kind: 'prompt', requestId: 'a', content }])
  const reader = sessionStream(session, t.signal, () => {}, true).body.getReader()
  t.after(() => reader.cancel())
  const decode = data => JSON.parse(new TextDecoder().decode(data).split('data: ')[1])
  const initial = decode((await reader.read()).value)
  assert.deepEqual(initial.log[0].content[1].resource, { uri: 'dsh-session:private' })
  let bytes = 0
  for (let index = 0; index < 32; index++) {
    session.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } })
    const { value } = await reader.read()
    bytes += value.length
    const delta = decode(value)
    assert.equal(delta.from, index + 1)
    assert.equal(delta.log.length, 1)
    assert.equal(delta.baseRevision, initial.revision + index)
  }
  t.diagnostic('32 个单字符分片的 SSE 总字节数 ' + bytes)
  assert.ok(bytes < 32768)
  session.applyHistory(transport, [{ kind: 'prompt', requestId: 'b', content: [] }])
  const replacement = decode((await reader.read()).value)
  assert.equal(replacement.baseRevision, undefined)
  assert.equal(replacement.log[0].requestId, 'b')
})

test('错位增量不会写入已有快照，重连后接受新的完整历史', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const closed = Promise.withResolvers()
  const snapshots = []
  const open = async () => {
    const snapshot = { revision: 5, log: ['first'] }
    const wrong = { baseRevision: 4, from: 1, revision: 6, log: ['wrong'] }
    const initial = 'data: ' + JSON.stringify(snapshot) + '\n\n'
    return new Response(snapshots.length ? initial : initial + 'event: delta\ndata: ' + JSON.stringify(wrong) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  }
  watchAcpSession(open, {}, t.signal, value => snapshots.push(value), closed.resolve)
  assert.match((await closed.promise).message, /版本/)
  t.mock.timers.tick(3000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(snapshots.map(snapshot => snapshot.log), [['first'], ['first']])
})

test('后续消息不重复扫描已投影的后台任务，结束事件能移除任务', async t => {
  const record = new AcpSession({ sessionId: 'a', cwd: '/workspace' }, () => {})
  record.useNewSession({ signal: t.signal }, {}, { grok: true })
  let reads = 0
  record.update({ sessionUpdate: 'task_backgrounded', task_id: 'one', get command() { reads++; return 'test' } })
  assert.equal(record.snapshot.acpManagement.tasks[0].command, 'test')
  const before = reads
  record.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } })
  assert.equal(record.snapshot.acpManagement.tasks[0].id, 'one')
  assert.equal(reads, before)
  record.update({ sessionUpdate: 'task_completed', task_id: 'one' })
  assert.deepEqual(record.snapshot.acpManagement.tasks, [])
})
