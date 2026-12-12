import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpSession } from '../src/host/acp/session.mjs'
import { sessionStream } from '../src/host/acp/session-stream.mjs'
import { watchAcpSession } from '../src/client/native-acp/transport.js'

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
