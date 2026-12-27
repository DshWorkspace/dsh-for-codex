import assert from 'node:assert/strict'
import test from 'node:test'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpProjections, createAcpProjections } from '../src/client/native-acp/projections.js'
import { createOpenCodeEvents } from '../src/host/acp/opencode/events.mjs'
import { openCodeContent, projectOpenCodeMessages, readOpenCodeHistory } from '../src/host/acp/opencode/history.mjs'
import { turnMessages } from '../src/host/acp/history-read.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'

const sessionID = 'ses_test'
const cwd = '/work'
const capabilities = { opencode: true, loadSession: true }
const model = { providerID: 'local', id: 'vendor/model', variant: 'high' }
const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }
const secret = 'should-not-appear'
const text = text => ({ type: 'text', text })
const user = (id, body, created) => ({ type: 'user', id, text: body, time: { created } })
const assistant = (id, created, content, completed, finish) => ({
  type: 'assistant', id, agent: 'build', model, time: { created, firstToken: created + 5, completed },
  content, finish, ...(completed && { tokens }), native: { auth: secret }, credentialID: secret,
})
const idle = (id, created, outcome = 'succeeded') => ({ id, type: 'idle', time: { created }, outcome })
const visible = (log, type, status = 'idle') => projectAcpEvents(log, status, 'OpenCode', new Map(), cwd, capabilities)
  .filter(item => item.event.type === type).map(item => item.event.data)

async function attach(t, messages = [], inbox, observed) {
  const log = projectOpenCodeMessages(messages, undefined, observed)
  const record = new AcpSession({ cwd, sessionId: sessionID }, () => {})
  const live = { start() {}, close() {}, queue: [], tasks: [], interactions: [] }
  await record.open({ signal: t.signal, ready: capabilities, attach: () => ({ log, live }) })
  const project = createOpenCodeEvents(record, log, inbox)
  function send(type, created, data = {}, buffered = false) {
    return project({ type: 'session.' + type, id: 'evt_' + created, created, data: { sessionID, ...data } }, buffered)
  }
  return { record, log, send }
}

test('OpenCode 分页保留原生顺序和锚点，跨页插话、外部输入与工具步骤共享同一轮', async t => {
  const first = user('msg_dsh_req', 'hello', 10)
  const mid = assistant('msg_step1', 20, [text('step')], 40, 'tool-calls')
  const steer = user('msg_external', 'also', 45)
  const last = assistant('msg_step2', 50, [text('answer')], 60, 'stop')
  const pages = [
    { data: [idle('msg_90', 90), last, steer], cursor: { next: 'opaque' } },
    { data: [steer, mid, first], cursor: {} },
  ]
  const client = { message: { list(input, { signal }) {
    assert.equal(signal, t.signal)
    assert.equal(input.sessionID, sessionID)
    if (pages.length === 2) assert.equal(input.order, 'desc')
    else {
      assert.equal(input.cursor, 'opaque')
      assert.ok(!('order' in input))
    }
    return pages.shift()
  } } }
  const original = [text('hello'), { type: 'resource_link', uri: 'file:///file', name: 'file' }]
  let recent
  const log = await readOpenCodeHistory(client, sessionID, t.signal, new Map([['req', original]]), page => { recent = page })
  assert.equal(pages.length, 0)
  assert.equal(recent[0].requestId, 'msg_external')
  assert.ok(log.every(row => row.replay))
  assert.deepEqual(log.map(row => row.kind), ['prompt', 'update', 'steer', 'update', 'done'])
  assert.equal(log[0].content, original)
  assert.equal(log[2].requestId, 'msg_external')
  const turns = acpHistoryTurns(log)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].requestId, 'req')
  assert.deepEqual(turns[0].rewind, { cursorId: first.id })
  assert.deepEqual(turns[0].fork, { throughTurnId: first.id })
  const { codexStats, codexTurnEnvironments, tokenUsage } = acpProjections({ log, capabilities, status: 'idle', info: { cwd } })
  assert.equal(codexStats.calls, 2)
  assert.equal(codexStats.durationMs, 80)
  assert.equal(codexStats.ttftMs, 15)
  assert.deepEqual(codexTurnEnvironments.get('1'), { model: 'local/vendor/model', effort: 'high', workMode: 'build', cwd })
  assert.deepEqual(tokenUsage, { totalTokens: 42, uncachedInputTokens: 20, cacheReadTokens: 6,
    cacheWriteTokens: 2, reasoningTokens: 4, outputTokens: 14 })
  assert.ok(!JSON.stringify(log).includes(secret))
})

test('OpenCode 只预览首个未完成页面，取消及无效游标均不继续读取', async () => {
  const stop = new AbortController()
  let pages = 0
  const client = { message: { list() {
    pages++
    return { data: [user('msg_1', 'one', 1)], cursor: { next: 'repeat' } }
  } } }
  await assert.rejects(readOpenCodeHistory(client, sessionID, stop.signal, undefined, () => stop.abort()), { name: 'AbortError' })
  assert.equal(pages, 1)
  await assert.rejects(readOpenCodeHistory(client, sessionID), /重复的消息游标/u)
  assert.equal(pages, 3)
})

test('OpenCode 文件仅恢复图片和显示名，隐藏引用正文、技能正文和未核对的下载地址', () => {
  const content = openCodeContent({ text: 'go', skills: [{ name: 'foo', text: secret }], files: [
    { name: 'inline.png', data: 'AQID', mime: 'image/png', source: { type: 'inline' } },
    { name: 'guide.pdf', data: secret, mime: 'application/pdf', source: { type: 'uri', uri: secret } },
    { name: 'dsh-session.txt', description: 'dsh-session:a', mime: 'text/plain', data: secret },
  ] })
  assert.deepEqual(content, [text('/foo go'), { type: 'image', data: 'AQID', mimeType: 'image/png' }, text('@guide.pdf'),
    { type: 'resource', resource: { uri: 'dsh-session:a' } }])
})

test('OpenCode 以原生回显发起轮次，正文和推理独立计数，完整帧替换预览，工具步骤不结算', async t => {
  const { record, log, send } = await attach(t)
  const inboxID = 'msg_dsh_request'
  const assistantMessageID = 'msg_assistant'
  const part = { assistantMessageID, ordinal: 0 }
  send('inbox.enqueued', 1, { inboxID, item: { type: 'user', delivery: 'queue', payload: { text: 'hello' } } })
  assert.equal(log.length, 0)
  send('execution.started', 2)
  send('inbox.delivered', 5, { inboxID })
  send('inbox.delivered', 6, { inboxID })
  send('step.started', 7, { assistantMessageID, agent: 'build', model, started: 7 })
  send('step.first-token', 8, { assistantMessageID })
  send('reasoning.started', 9, part)
  send('reasoning.delta', 10, { ...part, delta: 'thought' })
  send('reasoning.ended', 11, { ...part, text: 'thought', native: { key: secret } })
  send('text.started', 12, part)
  send('text.delta', 13, { ...part, delta: 'live' })
  send('text.delta', 14, { ...part, delta: ' preview' })
  assert.deepEqual(visible(log, 'assistant/message', 'running').map(item => item.message.content),
    [[{ type: 'reasoning', text: 'thought' }], [text('live preview')]])
  send('text.ended', 15, { ...part, text: 'corrected' })
  const call = { assistantMessageID, id: 'call' }
  send('tool.input.started', 16, { ...call, name: 'shell' })
  send('tool.input.delta', 17, { ...call, delta: secret })
  send('tool.called', 18, { ...call, input: { command: 'pwd', workdir: cwd, headers: secret } })
  send('tool.success', 20, { ...call, metadata: { exit: 0, auth: secret }, content: [text(cwd)] })
  send('text.started', 21, { ...part, ordinal: 1 })
  send('text.ended', 22, { ...part, ordinal: 1, text: 'after tool' })
  send('step.ended', 24, { assistantMessageID, tokens, finish: 'tool-calls' })
  assert.equal(record.running, true)
  assert.equal(visible(log, 'turn/end', 'running').length, 0)
  send('execution.succeeded', 30)
  assert.equal(record.running, false)
  assert.equal(visible(log, 'user/message').length, 1)
  assert.deepEqual(visible(log, 'assistant/message').map(item => item.message.content[0].text), ['thought', 'corrected', 'after tool'])
  assert.deepEqual(visible(log, 'tool/call').map(item => item.name), ['bash'])
  assert.equal(visible(log, 'tool/result')[0].message.content[0].text, cwd)
  assert.equal(visible(log, 'turn/end').length, 1)
  assert.equal(acpProjections(record.snapshot).codexStats.ttftMs, 3)
  assert.equal(acpProjections(record.snapshot).tokenUsage.totalTokens, 21)
  assert.ok(!JSON.stringify([...turnMessages(log)]).includes('preview'))
  assert.ok(!JSON.stringify(log).includes(secret))
})

test('OpenCode 已发布的快照不因缓冲区旧事件重复，接手中的文字、工具及用量继续更新', async t => {
  const assistantMessageID = 'msg_step'
  const { record, log, send } = await attach(t, [
    user('msg_u', 'past', 1), assistant('msg_past', 3, [text('done')], 8, 'stop'), idle('msg_9', 9),
    user('msg_dsh_live', 'continue', 10),
    assistant(assistantMessageID, 20, [
      { type: 'tool', name: 'read', id: 'old', time: { created: 21, completed: 22 },
        state: { status: 'completed', input: { path: 'old' }, content: [text('previous')] } },
      { type: 'tool', name: 'shell', id: 'open', time: { created: 23, ran: 24 },
        state: { status: 'running', input: { command: 'pwd', secret } } },
      text('part'),
    ]),
  ], [], 25)
  const before = structuredClone(log)
  send('execution.started', 2, {}, true)
  send('execution.succeeded', 9, {}, true)
  send('inbox.delivered', 10, { inboxID: 'msg_dsh_live' }, true)
  assert.deepEqual(log, before)
  send('execution.started', 10, {}, true)
  const current = structuredClone(log)
  send('text.delta', 11, { assistantMessageID: 'msg_past', ordinal: 0, delta: 'old' }, true)
  send('step.started', 20, { assistantMessageID, agent: 'build', model, started: 20 }, true)
  send('tool.success', 22, { assistantMessageID, id: 'old', content: [text('again')] }, true)
  send('tool.called', 24, { assistantMessageID, id: 'open', input: { command: 'pwd' } }, true)
  send('text.delta', 25, { assistantMessageID, ordinal: 0, delta: 'part' }, true)
  assert.deepEqual(log, current)
  send('text.delta', 26, { assistantMessageID, ordinal: 0, delta: 'ial' }, true)
  assert.equal(visible(log, 'assistant/message', 'running').at(-1).message.content[0].text, 'partial')
  send('tool.success', 27, { assistantMessageID, id: 'open', content: [text(cwd)], metadata: { exit: 0 } })
  send('text.ended', 28, { assistantMessageID, ordinal: 0, text: 'partial' })
  send('step.ended', 29, { assistantMessageID, tokens, finish: 'stop' })
  send('execution.succeeded', 30)
  send('execution.succeeded', 30)
  assert.deepEqual(visible(log, 'tool/result').map(item => item.message.content[0].text), ['previous', cwd])
  assert.deepEqual(visible(log, 'turn/end').map(item => item.reason.kind), ['completed', 'completed'])
  assert.equal(acpProjections(record.snapshot).tokenUsage.totalTokens, 42)
  assert.equal(send('text.delta', 31, { assistantMessageID: 'msg_missing', ordinal: 0, delta: 'lost' }), true)
  assert.equal(send('inbox.delivered', 32, { inboxID: 'msg_missing' }), true)
  assert.ok(!JSON.stringify(log).includes(secret))
})

test('OpenCode 同一次执行中的转插话与排队输入分界正确，回放后分支和回退锚点仍指向根输入', async t => {
  const { record, log, send } = await attach(t, [], ['msg_a', 'msg_b', 'msg_c'].map(id =>
    ({ id, type: 'user', delivery: 'queue', payload: { text: id } })))
  send('execution.started', 1)
  send('inbox.delivered', 2, { inboxID: 'msg_a' })
  send('inbox.delivery.changed', 3, { inboxID: 'msg_b', delivery: 'steer' })
  send('inbox.delivered', 4, { inboxID: 'msg_b' })
  send('step.started', 5, { assistantMessageID: 'msg_x', agent: 'build', model, started: 5 })
  send('text.ended', 11, { assistantMessageID: 'msg_x', ordinal: 0, text: 'one' })
  send('step.ended', 12, { assistantMessageID: 'msg_x', finish: 'stop', tokens })
  send('inbox.delivered', 13, { inboxID: 'msg_c' })
  assert.ok(record.running)
  send('execution.interrupted', 14, { reason: 'user' })
  const replay = projectOpenCodeMessages([
    user('msg_a', 'msg_a', 2), user('msg_b', 'msg_b', 4), assistant('msg_x', 5, [text('one')], 12, 'stop'),
    user('msg_c', 'msg_c', 13), idle('msg_14', 14, 'interrupted'),
  ])
  for (const entries of [log, replay]) {
    const turns = acpHistoryTurns(entries)
    assert.deepEqual(turns.map(item => item.requestId), ['msg_a', 'msg_c'])
    assert.deepEqual(turns[0].fork, { baseHistoryBlobId: 'msg_c' })
    assert.deepEqual(turns[1].rewind, { cursorId: 'msg_c' })
    assert.deepEqual(visible(entries, 'turn/end').map(item => item.reason.kind), ['completed', 'aborted'])
    assert.equal(visible(entries, 'user/message').length, 3)
    assert.equal(visible(entries, 'agent/inbox/spliced')[0].target, 'next-step')
  }
})

test('OpenCode 末段生成中收到的插话按提交标记与原生投递还原，不采纳外部消息的同名字段', async t => {
  const id = 'msg_dsh_follow'
  const messages = [user('msg_a', 'first', 1), assistant('msg_x', 2, [text('one')], 10, 'stop')]
  const subsequent = user(id, 'follow', 12)
  const marked = { ...subsequent, metadata: { 'dsh/steer': true } }
  assert.equal(projectOpenCodeMessages([...messages, marked]).at(-1).kind, 'steer')
  assert.equal(projectOpenCodeMessages([...messages, { ...marked, id: 'msg_outside' }]).at(-1).kind, 'prompt')
  const { record, log, send } = await attach(t, messages, [
    { id, type: 'user', delivery: 'queue', payload: { text: 'follow' } },
  ])
  record.nativeInputs.set('follow', [text('follow')])
  send('inbox.delivery.changed', 11, { inboxID: id, delivery: 'steer' })
  send('inbox.delivered', 12, { inboxID: id })
  assert.equal(log.at(-1).kind, 'steer')
  assert.equal(projectOpenCodeMessages([...messages, subsequent], record.nativeInputs).at(-1).kind, 'steer')
  assert.equal(projectOpenCodeMessages([...messages, subsequent], new Map()).at(-1).kind, 'prompt')
})

test('OpenCode 共享压缩输入 ID 只生成压缩事件，独立 Shell 不会冒充可回退的用户消息', async t => {
  const inputID = 'msg_compact'
  const { log, send } = await attach(t, [], [{ id: inputID, type: 'compaction', delivery: 'queue' }])
  send('execution.started', 1)
  send('inbox.delivered', 2, { inboxID: inputID })
  send('compaction.started', 3, { inputID, reason: 'manual' })
  send('compaction.delta', 4, { text: secret })
  send('compaction.ended', 5, { reason: 'manual', text: secret, tokens })
  send('execution.succeeded', 6)
  const replay = projectOpenCodeMessages([
    { id: inputID, type: 'compaction', status: 'completed', reason: 'manual', summary: secret, tokens, time: { created: 3 } },
    idle('msg_6', 6),
    { id: 'msg_shell', type: 'shell', shellID: 'sh', command: 'pwd', time: { created: 7, completed: 8 },
      status: 'exited', exit: 0, output: { output: cwd } },
  ])
  for (const entries of [log, replay]) {
    assert.equal(visible(entries, 'compaction/start').length, 1)
    assert.equal(visible(entries, 'compaction/end').length, 1)
    assert.equal(visible(entries, 'user/message').length, 0)
    assert.ok(!JSON.stringify(entries).includes(secret))
  }
  assert.equal(visible(replay, 'tool/result')[0].message.content[0].text, cwd)
  assert.equal(acpHistoryTurns(replay)[0].rewind, undefined)
})

test('OpenCode 独立压缩只计入会话累计，轮中压缩随本轮结算，状态用量与底栏一致', async t => {
  const initial = [user('msg_a', 'first', 1), assistant('msg_x', 2, [text('answer')], 9, 'stop'), idle('msg_10', 10)]
  const compact = { type: 'compaction', id: 'msg_compact', status: 'completed', reason: 'manual',
    tokens: { ...tokens, input: 40 }, time: { created: 12 } }
  const { record, log, send } = await attach(t, initial)
  const project = createAcpProjections()
  const first = project(record.snapshot, undefined, 0)
  assert.equal(first.tokenUsage.totalTokens, 21)
  const from = log.length
  send('execution.started', 11)
  send('compaction.started', 12, { inputID: compact.id, reason: 'manual' })
  send('compaction.ended', 13, { tokens: compact.tokens })
  send('execution.succeeded', 14)
  const messages = [...initial, compact, idle('msg_14', 14)]
  const replay = list => acpProjections({ log: projectOpenCodeMessages(list), capabilities, status: 'idle' })
  for (const projected of [project(record.snapshot, undefined, from), replay(messages)]) {
    assert.equal(projected.tokenUsage.totalTokens, 72)
    assert.equal(projected.usage.totalTokens, 72)
    assert.deepEqual(projected.codexStats.byTurn, first.codexStats.byTurn)
  }
  const next = replay([...messages, user('msg_b', 'second', 20),
    { ...compact, id: 'msg_auto', reason: 'auto', time: { created: 21 } },
    assistant('msg_y', 23, [text('after compact')], 30, 'stop'), idle('msg_31', 31)])
  assert.equal(next.codexStats.byTurn.get('2').usage.totalTokens, 72)
  assert.equal(next.tokenUsage.totalTokens, 144)
  assert.equal(next.usage.totalTokens, 144)
})

test('OpenCode 压缩失败在实时和重放中都标为失败，不泄露原始诊断', async t => {
  const error = { type: 'compaction.failed', message: secret }
  const { log, send } = await attach(t)
  send('execution.started', 1)
  send('compaction.started', 2, { inputID: 'msg_2' })
  send('compaction.failed', 3, { error })
  send('execution.succeeded', 4)
  const saved = projectOpenCodeMessages([
    { id: 'msg_2', type: 'compaction', status: 'failed', reason: 'manual', error, time: { created: 2 } },
    idle('msg_4', 4),
  ])
  for (const entries of [log, saved]) {
    assert.match(visible(entries, 'compaction/end')[0].error, /压缩失败/)
    assert.ok(!JSON.stringify(entries).includes(secret))
  }
})

test('OpenCode 成功回执还原文件差异、任务和问答，重用的调用 ID 不串到其他步骤', () => {
  const done = (name, input, metadata) => ({ type: 'tool', name, id: 'call', time: { created: 4, completed: 5 },
    state: { status: 'completed', input: { ...input, secret }, metadata: { ...metadata, secret }, content: [text('ok')] } })
  const log = projectOpenCodeMessages([
    user('msg_u', 'change', 1),
    assistant('msg_a', 2, [done('edit', { path: 'a.js' },
      { files: [{ file: 'a.js', patch: '--- a.js\n+++ a.js\n@@ -1 +1 @@\n-abc\n+xyz\n' }] })], 6, 'tool-calls'),
    assistant('msg_b', 7, [done('todowrite', {}, { todos: [{ content: 'change', status: 'completed', secret }] })], 10, 'tool-calls'),
    assistant('msg_c', 11, [done('question', { questions: [{ question: 'Pick', options: [{ label: 'a' }], multiple: true }] },
      { answers: [['a', 'b, c']] })], 16, 'tool-calls'),
    idle('msg_18', 18),
  ])
  const calls = visible(log, 'tool/call')
  assert.deepEqual(calls.map(item => item.name), ['edit', 'todo_write', 'ask_user_question'])
  const results = visible(log, 'tool/result')
  assert.deepEqual(results[0].meta.diffs, [{ path: '/work/a.js', oldText: 'abc\n', newText: 'xyz\n' }])
  assert.deepEqual(calls[2].acpQuestion.answers, [{ id: 'q0', selected: ['a'], custom: 'b, c' }])
  assert.deepEqual(acpProjections({ log, capabilities }).todos, [{ content: 'change', status: 'completed' }])
  assert.ok(!JSON.stringify(log).includes(secret))
})

test('OpenCode 错误提示按已知错误类别生成，不暴露提供商响应、内部指令或原始异常', async t => {
  const error = { type: 'provider.rate-limit', status: 429, message: secret, response: { body: secret } }
  const { log, send } = await attach(t, [user('msg_1', 'hello', 1)])
  send('execution.started', 2)
  send('execution.failed', 3, { error })
  const replay = projectOpenCodeMessages([user('msg_1', 'hello', 1),
    { id: 'msg_2', type: 'system', text: secret, time: { created: 2 } }, { ...idle('msg_3', 3, 'failed'), error }])
  for (const entries of [log, replay]) {
    assert.ok(!JSON.stringify(entries).includes(secret))
    const [{ reason }] = visible(entries, 'turn/end')
    assert.equal(reason.kind, 'error')
    assert.match(reason.error.message, /限流.*429/u)
  }
})
