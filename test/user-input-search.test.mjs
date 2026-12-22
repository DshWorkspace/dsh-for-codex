import assert from 'node:assert/strict'
import test from 'node:test'
import { searchUserInputs } from '../src/host/user-input-search.mjs'
import { encodeQuestionReplies } from '../src/shared/question-replies.js'
import { chunk, fixture, sessionId } from './support/acp-history.mjs'

const user = (text, id) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] })
const agent = { type: 'agentMessage', id: 'assistant', text: '查看显存占用' }
const page = (data, nextCursor) => ({ data, nextCursor })
const hit = (id, historyMode = 'paginated') => ({ thread: { id, historyMode }, snippet: agent.text })

test('Codex 混合摘要、命中和消息分开分页，核实同轮后续用户输入并排除助手、其他项目', async t => {
  const params = { searchTerm: '显存' }
  const ids = new Set(['one', 'two'])
  const rpc = async (method, { cursor, threadId, itemIds }) => {
    if (method === 'thread/search') return cursor ? page([hit('two')]) : page([hit('one'), hit('outside')], 'more')
    assert.ok(ids.has(threadId))
    if (method === 'thread/searchOccurrences') {
      if (!cursor) return page([{ turnId: 'turn', itemId: 'assistant' }], threadId === 'two' ? 'later' : null)
      return page([{ turnId: 'turn', itemId: 'assistant' }, { turnId: 'turn', itemId: 'user' }])
    }
    assert.equal(method, 'thread/items/read')
    assert.equal(itemIds.length, 1)
    return page([{ item: itemIds[0] === 'assistant' ? agent : user('请查看显存', 'user') }])
  }
  const first = await searchUserInputs(rpc, params, ids, t.signal)
  assert.deepEqual(first, { items: [], nextCursor: 'more', failed: false })
  const second = await searchUserInputs(rpc, { ...params, cursor: first.nextCursor }, ids, t.signal)
  assert.deepEqual(second.items, [{ sessionId: 'two', snippet: '请查看显存' }])
  assert.equal(second.failed, false)
})

test('旧版 Codex 按轮次分页，助手拟定的问题不命中，用户答复可检索', async t => {
  const reply = user(encodeQuestionReplies([{ questionItemId: 'item', question: '显存', answer: 'My GPU' }]))
  const rpc = async (method, { cursor }) => {
    if (method === 'thread/search') return page([hit('old', 'legacy')])
    assert.equal(method, 'thread/turns/list')
    return cursor ? page([{ items: [reply] }]) : page([{ items: [agent] }], 'older')
  }
  const search = searchTerm => searchUserInputs(rpc, { searchTerm }, new Set(['old']), t.signal)
  assert.deepEqual((await search('显存')).items, [])
  assert.deepEqual((await search('my gpu')).items, [{ sessionId: 'old', snippet: 'My GPU' }])
})

test('Codex 单个候选不可读时保留同批结果，不把混合摘要当作用户输入', async t => {
  const rpc = async (method, { threadId }) => {
    if (method === 'thread/search') return page([hit('removed'), hit('kept')])
    if (threadId === 'removed') throw new Error('deleted')
    if (method === 'thread/searchOccurrences') return page([{ turnId: 'turn', itemId: 'item' }])
    return page([{ item: user('搜索显存', 'item') }])
  }
  const result = await searchUserInputs(rpc, { searchTerm: '显存' }, new Set(['removed', 'kept']), t.signal)
  assert.equal(result.failed, true)
  assert.deepEqual(result.items, [{ sessionId: 'kept', snippet: '搜索显存' }])
})

const search = (f, query) => f.act('search', { userInputs: true, sessionIds: [sessionId], query, filter: 'show' })

test('ACP 按消息合并用户分片，只读命中后续输入，排除助手与子会话', async () => {
  const f = fixture({ sessionRead: true }, (method, params, notify) => {
    assert.equal(method, '_session/read')
    notify(chunk('user', '开头', 'one'))
    notify(chunk('agent', '回答显存', 'two'))
    notify(chunk('user', '查询显', 'three'))
    notify(chunk('user', '存占用', 'three'))
    notify({ ...chunk('user', '子任务', 'four'), childSessionId: 'child' })
    return {}
  })
  assert.deepEqual((await search(f, '显存')).items, [{ sessionId, snippet: '查询显存占用' }])
  assert.deepEqual((await search(f, '回答显存')).items, [])
  assert.deepEqual((await search(f, '子任务')).items, [])
  assert.ok(f.calls.every(([method]) => method === '_session/read'))
})

test('ACP 不为搜索执行 load，已有会话可搜索，具名历史缓存与普通搜索共享角色', async () => {
  const f = fixture({ loadSession: true }, assert.fail)
  assert.deepEqual((await search(f, 'needle')).items, [])
  f.record.applyHistory(f.transport, [{ kind: 'prompt', content: [{ type: 'text', text: 'Needle' }] }])
  assert.deepEqual((await search(f, 'needle')).items, [{ sessionId, snippet: 'Needle' }])
  assert.equal(f.calls.length, 0)
  const saved = fixture({ air: ['sessionTranscriptText'] }, () => ({
    sessions: [{ sessionId, _meta: { jetbrains: { air: { transcriptTextSnapshot: { messages: [
      { text: 'unknown' }, { role: 'assistant', text: 'answer' }, { role: 'user', text: 'question' },
    ] } } } } }],
  }))
  assert.equal((await saved.act('search', { query: 'answer' })).items.length, 1)
  assert.deepEqual((await search(saved, 'unknown')).items, [])
  assert.deepEqual((await search(saved, 'answer')).items, [])
  assert.deepEqual((await search(saved, 'question')).items, [{ sessionId, snippet: 'question' }])
})

test('ACP 的普通侧栏搜索缓存无角色时，用户输入查询仍通过只读接口核实', async () => {
  const f = fixture({ sessionRead: true, air: ['sessionTranscriptText'] }, (method, params, notify) => {
    if (method === '_session/batch_get') return {
      sessions: [{ sessionId, _meta: { jetbrains: { air: { transcriptTextSnapshot: { messages: [{ text: 'mixed' }] } } } } }],
    }
    assert.equal(method, '_session/read')
    notify(chunk('user', 'known user', 'one'))
    return {}
  })
  f.record.info.updatedAt = '2026-12-20T00:00:00Z'
  assert.equal((await f.act('search', { query: 'mixed' })).items.length, 1)
  assert.deepEqual((await search(f, 'known user')).items, [{ sessionId, snippet: 'known user' }])
  assert.deepEqual(f.calls.map(([method]) => method), ['_session/batch_get', '_session/read'])
})

test('ACP 索引只提取根会话原话，同时间戳失效、移除和重连不得复用旧版本', async t => {
  const { invalidateHistorySearch } = await import('../src/host/acp/history-catalog.mjs')
  let text = 'first'
  const f = fixture({ sessionRead: true }, (method, params, notify) => {
    assert.equal(method, '_session/read')
    notify(chunk('user', text, 'one'))
    notify(chunk('agent', 'reply', 'two'))
    notify({ ...chunk('user', 'nested', 'three'), childSessionId: 'child' })
    return {}
  })
  const inputs = request => f.history.inputs(f.transport, request, t.signal)
  const rows = await inputs({})
  assert.equal(rows.length, 1)
  assert.deepEqual(await inputs({ rows }), [['first']])
  text = 'second'
  invalidateHistorySearch(f.transport, sessionId)
  assert.deepEqual(await inputs({ rows }), [undefined])
  const updated = await inputs({})
  assert.deepEqual(await inputs({ rows: updated }), [['second']])
  assert.notEqual((await f.history.inputs({ ...f.transport }, {}, t.signal))[0].version, updated[0].version)
  f.discovered.clear()
  assert.deepEqual(await inputs({ ids: [sessionId] }), [])
  assert.deepEqual(await inputs({ rows: updated }), [undefined])
})

test('ACP 索引按轮次区分回复，合并分片，跳过思考和子会话，旧客户端只收到原话', async t => {
  const f = fixture({ sessionRead: true }, (method, params, notify) => {
    notify(chunk('user', '开头', 'one'))
    notify(chunk('agent', '过程', 'two'))
    notify({ ...chunk('agent', '隐藏', 'thought'), sessionUpdate: 'agent_thought_chunk' })
    notify(chunk('agent', '最终', 'three'))
    notify(chunk('agent', '内容', 'three'))
    notify({ ...chunk('agent', '子任务', 'child'), childSessionId: 'child' })
    notify(chunk('user', '下一轮', 'four'))
    notify(chunk('agent', '另一个答复', 'five'))
    return {}
  })
  const inputs = request => f.history.inputs(f.transport, request, t.signal)
  const rows = await inputs({})
  assert.deepEqual(await inputs({ rows, replies: true }), [['开头', { reply: 'commentary', text: '过程' },
    { reply: 'final', text: '最终内容' }, '下一轮', { reply: 'final', text: '另一个答复' }]])
  assert.deepEqual(await inputs({ rows }), [['开头', '下一轮']])
})

test('ACP 仅 load 的 Agent 不启动会话，不把临时正文写入持久层', async t => {
  const f = fixture({ loadSession: true }, assert.fail)
  const list = () => f.history.inputs(f.transport, {}, t.signal)
  const rows = await list()
  assert.equal(rows[0].durable, false)
  assert.deepEqual(await f.history.inputs(f.transport, { rows }, t.signal), [[]])
  f.record.applyHistory(f.transport, [{ kind: 'prompt', content: [{ type: 'text', text: '已加载' }] }])
  assert.deepEqual(await f.history.inputs(f.transport, { rows }, t.signal), [undefined])
  assert.deepEqual(await f.history.inputs(f.transport, { rows: await list() }, t.signal), [['已加载']])
  assert.equal(f.calls.length, 0)
})

test('按原生游标提取 Codex 旧历史与远程分页记录，不拼接问答或遗漏插话', async () => {
  const { readInputTexts } = await import('../src/host/user-input-search.mjs')
  const reply = user(encodeQuestionReplies([{ questionItemId: 'id', question: '题目', answer: '答复' }]))
  for (const historyMode of ['legacy', 'paginated']) {
    const paginated = historyMode === 'paginated'
    const rpc = async (method, { cursor }) => {
      assert.equal(method, paginated ? 'thread/items/list' : 'thread/turns/list')
      const items = cursor ? [reply] : [user('开头'), agent, user('后来')]
      return page(paginated ? items.map(item => ({ item })) : [{ items }], cursor ? null : 'older')
    }
    assert.deepEqual(await readInputTexts(rpc, { id: 'id', historyMode }), ['开头', '后来', '答复'])
    assert.deepEqual(await readInputTexts(rpc, { id: 'id', historyMode }, true),
      ['开头', { reply: 'final', text: agent.text }, '后来', '答复'])
  }
})

test('Codex 活动轮次过滤流式前缀，已完成的过程消息和较早答复仍可搜索', async () => {
  const { readInputTexts } = await import('../src/host/user-input-search.mjs')
  const rpc = async () => page([{ item: agent, turnId: 'now' },
    { item: { ...agent, phase: 'commentary', text: '处理中' }, turnId: 'now', completedAtMs: 1 },
    { item: { ...agent, phase: 'final_answer', text: '上次答复' }, turnId: 'old' }])
  assert.deepEqual(await readInputTexts(rpc, { id: 'thread', historyMode: 'paginated', status: { type: 'active' } }, true),
    [{ reply: 'commentary', text: '处理中' }, { reply: 'final', text: '上次答复' }])
})

test('索引流只有在 Web 声明支持时才返回无片段的回复命中', async t => {
  const { inputResponse } = await import('../src/host/input-stream.mjs')
  const user = { sessionId: 'u', snippet: '用户原话' }
  const reply = { sessionId: 'a', reply: 'commentary' }
  for (const replies of [false, true]) {
    const response = inputResponse([[reply, user]], t.signal, replies)
    const [frame] = (await response.text()).split('\n')
    assert.deepEqual(JSON.parse(frame.slice(6)).items, replies ? [reply, user] : [user])
  }
})
