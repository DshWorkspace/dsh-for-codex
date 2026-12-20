import test from 'node:test'
import assert from 'node:assert/strict'
import { installInputSearch } from '../src/client/native-dsh/input-search.js'

function provider(t, id, respond) {
  let registered
  const scope = {
    searchEverywhere: { register(value) { registered = value } },
    effect: setup => setup(),
  }
  installInputSearch({ inject: (_, setup) => setup(scope) }, id,
    nativeId => ({ nativeId, sourceId: id }), { getSnapshot: () => false })
  globalThis.document = { baseURI: 'http://localhost/' }
  t.after(() => { delete globalThis.document })
  t.mock.method(globalThis, 'fetch', async (_, { body }) => respond(JSON.parse(body)))
  return sessions => registered.userInputs({ query: 'match', sessions, signal: t.signal })
}

const hit = sessionId => ({ sessionId, snippet: 'match' })

test('旧 Codex Host 返回 JSON 时，普通会话继续按游标翻页并补查归档', async t => {
  const requests = []
  const search = provider(t, 'codex', request => {
    requests.push(request)
    if (request.archived) return Response.json({ items: [hit('old')] })
    if (!request.cursor) return Response.json({ items: [], nextCursor: 'next' })
    return Response.json({ items: [hit('new')] })
  })
  const rows = await Array.fromAsync(search([{ id: 'new' }, { id: 'old', archived: true }]))
  assert.deepEqual(rows.flat(), [hit('new'), hit('old')])
  assert.deepEqual(requests.map(r => r.sessionIds), [['new'], ['new'], ['old']])
  assert.equal(requests[1].cursor, 'next')
})

test('旧 ACP 服务在第 21 条命中后停止，网页分批核实剩余 ID', async t => {
  const requests = []
  const search = provider(t, 'mock', ({ sessionIds }) => {
    requests.push(sessionIds.length)
    return Response.json({ items: sessionIds.slice(0, 21).map(hit) })
  })
  const ids = Array.from({ length: 46 }, (_, i) => String(i))
  const rows = await Array.fromAsync(search(ids.map(id => ({ id }))))
  assert.deepEqual(rows.flat(), ids.map(hit))
  assert.deepEqual(requests, [46, 20, 5])
})

test('流式结果不等待最后一帧，中断必须报告部分失败', async t => {
  let source
  const search = provider(t, 'mock', () => new Response(new ReadableStream({
    start(controller) { source = controller },
  }), { headers: { 'Content-Type': 'text/event-stream' } }))
  const stream = search([{ id: 'one' }])
  const first = stream.next()
  source.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ items: [hit('one')] }) + '\n\n'))
  assert.deepEqual((await first).value, [hit('one')])
  source.close()
  await assert.rejects(stream.next(), /查询中断/)
})
