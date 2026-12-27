import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { turnMessages } from '../src/host/acp/history-read.mjs'
import { prompt } from './support/acp-agent.mjs'
import { setupOpenCode } from './support/opencode.mjs'

const command = process.env.DSH_OPENCODE_TEST_BIN
const agentId = 'fixture'
const options = { skip: !command, timeout: 60_000 }
const prompts = state => acpHistoryTurns(state.log).map(turn => turn.content[0].text)

const setup = t => setupOpenCode(t, command)

// 明确指定 OpenCode 2.x 后才运行。两个独立客户端共享本机服务，模型不会访问真实账号。
test('OpenCode 冷启动后接入外部执行、跨 Host 重启恢复审批与问答，发送、撤回和停止作用于同一服务', options, async t => {
  const fixture = await setup(t)
  const { cwd } = fixture
  const first = await fixture.open()
  assert.deepEqual(first.sessions, [])
  const peer = await fixture.peer()
  const { pid } = await peer.server.info()
  const { id: sessionId } = await peer.session.create({ location: { directory: cwd }, title: 'External',
    model: { id: 'probe', providerID: 'test-local' }, permissions: [{ action: 'verify', resource: '*', effect: 'ask' }] })
  const native = { sessionID: sessionId }
  fixture.pause()
  await peer.session.prompt({ ...native, text: 'from terminal' })
  const listed = await first.list()
  assert.equal(listed.sessions.find(row => row.sessionId === sessionId)?.cwd, cwd)
  const watch = await first.observe(sessionId)
  const streaming = await watch(state => state.status === 'running' && state.log.some(row => row.update?.content?.text === 'native'))
  assert.deepEqual(prompts(streaming), ['from terminal'])
  assert.ok(!JSON.stringify(streaming).includes('private-test-provider-key'))
  const permission = await peer.permission.create({ ...native, action: 'verify', resources: ['demo'] })
  const form = await peer.session.form.create({ ...native, title: 'answer', fields: [{ type: 'boolean', key: 'ok', required: true }] })
  const requests = await watch(state => state.permissions.length === 2)
  assert.deepEqual(requests.permissions.map(item => item.requestId), [permission.id, form.id])
  const queued = prompt(sessionId, randomUUID(), 'keep queued')
  await first.action(queued)
  await first.action(queued)
  const queuedState = await watch(state => state.queue.length === 1)
  assert.equal(queuedState.queue[0].requestId, queued.requestId)
  assert.equal((await peer.session.inbox.list(native)).length, 1)
  await fixture.stopHost()
  assert.equal((await peer.server.info()).pid, pid)
  const second = await fixture.open()
  const follow = await second.observe(sessionId)
  const resumed = await follow(state => state.permissions.length === 2 && state.queue.length === 1)
  assert.equal(resumed.queue[0].itemId, queuedState.queue[0].itemId)
  await second.action(prompt(sessionId, queued.requestId, 'different input'), 409)
  assert.equal((await peer.session.inbox.list(native))[0].payload.text, 'keep queued')
  await peer.permission.reply({ ...native, requestID: permission.id, decision: 'once' })
  await follow(state => state.permissions.length === 1 && state.permissions[0].requestId === form.id)
  await second.action({ action: 'permission', sessionId, requestId: form.id, answer: { action: 'accept', content: { ok: true } } })
  await follow(state => !state.permissions.length)
  assert.deepEqual(await peer.session.form.list(native), [])
  await second.action({ action: 'queue', sessionId, itemId: resumed.queue[0].itemId, change: { kind: 'remove' } })
  assert.deepEqual(await peer.session.inbox.list(native), [])
  await second.action(prompt(sessionId, randomUUID(), 'from DSH'))
  await follow(state => state.queue.some(row => row.content[0].text === 'from DSH'))
  fixture.resume()
  const settled = await follow(state => state.status === 'idle' && prompts(state).length === 2 && !state.queue.length)
  assert.deepEqual(prompts(settled), ['from terminal', 'from DSH'])
  const answers = [...turnMessages(settled.log)].filter(item => item.kind === 'assistant')
  assert.deepEqual(answers.map(item => item.blocks.map(block => block.text).join('')), ['native answer', 'native answer'])
  assert.equal(acpProjections(settled).tokenUsage.totalTokens, 88)
  fixture.pause()
  await second.action(prompt(sessionId, randomUUID(), 'stop this'))
  await follow(state => state.status === 'running' && state.log.at(-1)?.update?.content?.text === 'native')
  await second.action({ action: 'cancel', sessionId })
  await follow(state => state.status === 'idle' && state.log.at(-1)?.stopReason === 'cancelled')
  assert.equal((await peer.session.get(native)).outcome, 'interrupted')
})

test('OpenCode 新建、切换选项、历史同步、分支、仅回退对话、归档与恢复', options, async t => {
  const fixture = await setup(t)
  const { cwd } = fixture
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { session: { sessionId } } = await api.action({ action: 'new', cwd, defaults: { model: 'test-local/probe', mode: 'build' } })
  const native = { sessionID: sessionId }
  const watch = await api.observe(sessionId)
  await watch(state => state.status === 'idle' && state.configOptions.some(option => option.options?.some(item => item.value === 'test-local/other')))
  await api.action({ action: 'config', sessionId, configId: 'model', value: 'test-local/other' })
  assert.equal((await peer.session.get(native)).model.id, 'other')
  await peer.session.switchModel({ ...native, model: { providerID: 'test-local', id: 'probe' } })
  await watch(state => state.configOptions.some(option => option.id === 'model' && option.currentValue === 'test-local/probe'))
  await api.action({ action: 'rename', sessionId, title: 'DSH title' })
  assert.equal((await peer.session.get(native)).title, 'DSH title')
  await api.action(prompt(sessionId, randomUUID(), 'first'))
  await watch(state => state.status === 'idle' && state.info.idle && prompts(state).length === 1)
  await peer.session.prompt({ ...native, text: 'second' })
  const settled = await watch(state => state.status === 'idle' && prompts(state).length === 2 && state.log.at(-1)?.kind === 'done')
  const turns = acpHistoryTurns(settled.log)
  const { session: branch } = await api.action({ action: 'fork', sessionId, turn: 0, turnCount: 2, anchor: turns[0].fork })
  assert.notEqual(branch.sessionId, sessionId)
  const forkWatch = await api.observe(branch.sessionId)
  const copied = await forkWatch(state => state.status === 'idle' && !state.historyWasPartial)
  assert.deepEqual(prompts(copied), ['first'])
  assert.equal(copied.forkedFromId, sessionId)
  const file = join(cwd, 'keep.txt')
  await writeFile(file, 'unchanged')
  await api.action({ action: 'rewind', sessionId, turn: 1, turnCount: 2, anchor: turns[1].rewind, headTurnId: turns.at(-1).headTurnId })
  await watch(state => prompts(state).length === 1)
  assert.equal(await readFile(file, 'utf8'), 'unchanged')
  assert.deepEqual((await peer.message.list(native)).data.filter(row => row.type === 'user').map(row => row.text), ['first'])
  await api.action({ action: 'archive', sessionId })
  assert.ok((await peer.session.get(native)).time.archived)
  await api.action({ action: 'unarchive', sessionId })
  assert.equal((await peer.session.get(native)).time.archived, undefined)
  await api.action({ action: 'delete', sessionId: branch.sessionId })
  assert.ok(!(await api.list()).sessions.some(row => row.sessionId === branch.sessionId))
})

test('OpenCode 断线期间多次附着失败会结束旧订阅，后台恢复后可接回原生历史且不重发', options, async t => {
  const fixture = await setup(t)
  const api = await fixture.open()
  const native = await fixture.peer()
  const { cwd } = fixture
  const { session: { sessionId } } = await api.action({ action: 'new', cwd, defaults: { model: 'test-local/probe' } })
  const first = await api.observe(sessionId)
  await first(state => state.status === 'idle')
  await api.action({ action: 'rename', sessionId, title: 'Reconnect' })
  await api.action(prompt(sessionId, randomUUID(), 'before'))
  await first(state => state.info.idle && state.status === 'idle')
  const previous = (await native.server.info()).pid
  await fixture.stop()
  await first(state => state.status === 'unavailable')
  // 客户端只在流结束后重试。服务尚未启动时不能把下一次订阅挂在已失效的记录上。
  const signal = AbortSignal.timeout(2500)
  const during = await api.fetch('watch', { sessionId, agentId, cwd }, { signal })
  await during.text().catch(() => signal.throwIfAborted())
  assert.equal(signal.aborted, false)
  await fixture.cli('service', 'start')
  const current = await fixture.peer()
  assert.notEqual((await current.server.info()).pid, previous)
  await current.session.prompt({ sessionID: sessionId, text: 'after' })
  const restored = await api.observe(sessionId)
  const snapshot = await restored(state => state.status === 'idle' && prompts(state).includes('after'))
  assert.deepEqual(prompts(snapshot), ['before', 'after'])
  assert.equal(fixture.requests.filter(item => item.tools?.length).length, 2)
})

test('OpenCode 原生写入在 DSH 获批后执行，展示实际差异与窗口用量，计划恢复只查回执', options, async t => {
  const fixture = await setup(t)
  const { cwd } = fixture
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { id: sessionId } = await peer.session.create({ location: { directory: cwd }, title: 'Tools',
    model: { id: 'probe', providerID: 'test-local' }, permissions: [{ action: 'edit', resource: '*', effect: 'ask' }] })
  const native = { sessionID: sessionId }
  await api.list()
  const watch = await api.observe(sessionId)
  await watch(state => state.status === 'idle')
  const path = join(cwd, 'sample.txt')
  fixture.useTool('write', { path, content: 'approved' })
  await api.action(prompt(sessionId, randomUUID(), 'verify native tool'))
  const waiting = await watch(state => state.permissions.length)
  const [permission] = waiting.permissions
  assert.match(permission.toolCall.content[0].patch.text, /\+approved/)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await api.action({ action: 'permission', sessionId, requestId: permission.requestId, optionId: 'allow' })
  const done = await watch(state => state.status === 'idle' && state.info.idle && !state.permissions.length)
  assert.equal(await readFile(path, 'utf8'), 'approved')
  assert.equal(done.log.findLast(entry => entry.update?.toolCallId === permission.toolCall.toolCallId)?.update.status, 'completed')
  const status = await api.action({ action: 'status', sessionId })
  assert.equal(status.context.used, 40)
  assert.ok(status.context.total > 40)
  assert.equal(status.changes[0].path, 'sample.txt')
  assert.match(status.changes[0].patch.text, /\+approved/)
  await api.action({ action: 'unread', sessionId, value: false, idle: done.info.idle })
  assert.equal((await peer.session.get(native)).time.viewed, done.info.idle)
  const target = 'acp:fixture:' + sessionId
  const pending = { messageId: randomUUID(), targetSessionId: target }
  const saved = []
  await api.schedule.send(target, 'scheduled input', pending, false, async value => saved.push(value), t.signal)
  const next = await watch(state => state.status === 'idle' && state.info.idle > done.info.idle && prompts(state).includes('scheduled input'))
  const stale = await api.action({ action: 'unread', sessionId, value: false, idle: done.info.idle })
  assert.equal(stale.accepted, false)
  assert.equal((await peer.session.get(native)).time.viewed, done.info.idle)
  await api.action({ action: 'unread', sessionId, value: false, idle: next.info.idle })
  assert.equal((await peer.session.get(native)).time.viewed, next.info.idle)
  await api.schedule.send(target, 'scheduled input', pending, true, assert.fail, t.signal)
  assert.deepEqual(saved, [pending])
  const history = await peer.message.list({ ...native, order: 'asc' })
  assert.deepEqual(history.data.filter(row => row.type === 'user').map(row => row.text), ['verify native tool', 'scheduled input'])
  const search = await api.action({ action: 'search', query: 'scheduled', userInputs: true, sessionIds: [sessionId] })
  assert.deepEqual(search.items.map(row => row.sessionId), [sessionId])
  const markdown = await api.fetch('session-export', { sessionId, agentId })
  assert.equal(markdown.status, 200)
  assert.match(await markdown.text(), /scheduled input/)
})

test('OpenCode 跨页读取与检索保持原始顺序，嵌入引用不回传原文，子会话不参与根会话写入', options, async t => {
  const fixture = await setup(t)
  const { cwd } = fixture
  const api = await fixture.open()
  const peer = await fixture.peer()
  const configuration = { location: { directory: cwd }, model: { id: 'probe', providerID: 'test-local' } }
  const { id: source } = await peer.session.create({ ...configuration, title: 'Source' })
  // 超过消息页的 100 条上限。等待每轮真实结束，避免把排队输入误当成多轮。
  const messages = Array.from({ length: 35 }, (_, index) => 'external-private-' + index)
  for (const text of messages) {
    await peer.session.prompt({ sessionID: source, text })
    await peer.experimental.session.wait({ sessionID: source })
  }
  const { id: child } = await peer.session.create({ parentID: source, title: 'Child' })
  const { id: target } = await peer.session.create({ ...configuration, title: 'Target' })
  const { sessions } = await api.list()
  assert.equal(sessions.find(row => row.sessionId === child)?.parentId, source)
  await api.action(prompt(child, randomUUID(), 'invalid'), 409)
  const search = await api.action({ action: 'search', query: 'external-private-0', userInputs: true, sessionIds: [source] })
  assert.deepEqual(search.items.map(row => row.sessionId), [source])
  const original = await api.observe(source)
  const loaded = await original(state => state.status === 'idle' && !state.historyWasPartial)
  assert.deepEqual(prompts(loaded), messages)
  const watch = await api.observe(target)
  await watch(state => state.status === 'idle')
  const candidates = await api.fetch('session-references', {}, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId, sessionId: target, ids: [source, target] }) })
  const references = await candidates.json()
  assert.equal(references.length, 1)
  await api.action(prompt(target, randomUUID(), references[0].mention))
  const latest = await watch(state => state.status === 'idle' && state.info.idle)
  assert.ok(!JSON.stringify(latest).includes('external-private-'))
  const [message] = (await peer.message.list({ sessionID: target, order: 'asc' })).data
  assert.match(Buffer.from(message.files[0].data, 'base64').toString(), /external-private-0/)
  await fixture.stopHost()
  const again = await fixture.open()
  const reopened = await again.observe(target)
  const history = await reopened(state => state.status === 'idle' && !state.historyWasPartial)
  assert.ok(!JSON.stringify(history).includes('external-private-'))
  assert.deepEqual(prompts(history), [references[0].mention])
})

test('OpenCode 旧回复分支不带后续独立 Shell，压缩交给原生服务执行', options, async t => {
  const fixture = await setup(t)
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { cwd } = fixture
  const { id: sessionId } = await peer.session.create({ location: { directory: cwd }, title: 'Boundary',
    model: { id: 'probe', providerID: 'test-local' } })
  const native = { sessionID: sessionId }
  await peer.session.prompt({ ...native, text: 'initial' })
  await peer.experimental.session.wait(native)
  await peer.session.shell({ ...native, command: 'echo standalone' })
  await api.list()
  const watch = await api.observe(sessionId)
  const state = await watch(item => item.status === 'idle' && item.log.some(entry => entry.kind === 'shell'))
  const [reply, shell] = acpHistoryTurns(state.log)
  assert.ok(shell)
  const { session: branch } = await api.action({ action: 'fork', sessionId, turn: 0, turnCount: 2, anchor: reply.fork })
  const copied = await peer.message.list({ sessionID: branch.sessionId, order: 'asc' })
  assert.deepEqual(copied.data.map(message => message.type), ['user', 'assistant', 'idle'])
  fixture.reply('## Objective\nTest a session fork.\n\n## Work State\n### Completed\n- Ran a command.\n\n## Next Move\nCheck the branch.')
  await api.action({ action: 'manage', sessionId, input: { operation: 'compact' } })
  const compressed = await watch(item => item.log.some(entry => entry.update?.sessionUpdate === 'auto_compact_completed'))
  assert.equal(compressed.log.find(entry => entry.update?.sessionUpdate === 'auto_compact_completed').update.error, undefined)
  await peer.experimental.session.wait(native)
  assert.ok((await peer.message.list(native)).data.some(row => row.type === 'compaction' && row.status === 'completed'))
})

test('OpenCode 跨端替换末轮后拒绝旧回退，编辑校验失败不丢历史，正常编辑可重发', options, async t => {
  const fixture = await setup(t)
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { session: { sessionId } } = await api.action({ action: 'new', cwd: fixture.cwd, defaults: { model: 'test-local/probe' } })
  const native = { sessionID: sessionId }
  const watch = await api.observe(sessionId)
  const history = async () => (await peer.message.list({ ...native, order: 'asc' })).data
  const until = async text => acpHistoryTurns((await watch(state =>
    state.status === 'idle' && state.log.at(-1)?.kind === 'done' && prompts(state).at(-1) === text)).log)
  await api.action(prompt(sessionId, randomUUID(), 'first'))
  await until('first')
  await api.action(prompt(sessionId, randomUUID(), 'old'))
  const [first, old] = await until('old')
  const rewind = { action: 'rewind', sessionId, turn: 0, turnCount: 2, anchor: first.rewind, headTurnId: old.headTurnId }
  await peer.session.revert.stage({ ...native, messageID: old.rewind.cursorId, files: false })
  await peer.session.revert.commit(native)
  await peer.session.prompt({ ...native, text: 'replacement' })
  const [, latest] = await until('replacement')
  const before = (await history()).map(item => item.id)
  await api.action(rewind, 409)
  assert.notEqual(latest.headTurnId, old.headTurnId)
  assert.equal(latest.headTurnId, before.at(-1))
  // 模型变更也会追加原生消息，但不替换最后一轮回复。
  await peer.session.switchModel({ ...native, model: { providerID: 'test-local', id: 'other' } })
  await watch(state => state.configOptions.some(option => option.id === 'model' && option.currentValue === 'test-local/other'))
  const afterModel = (await history()).map(item => item.id)
  const edit = { ...rewind, headTurnId: latest.headTurnId, requestId: randomUUID() }
  const failure = await api.action({ ...edit, text: '/compact x' }, 400)
  assert.match(failure.error, /压缩命令/)
  assert.equal((await peer.session.get(native)).revert, undefined)
  assert.deepEqual((await history()).map(item => item.id), afterModel)
  await api.action({ ...edit, text: 'edited' })
  await until('edited')
  assert.deepEqual((await history()).filter(row => row.type === 'user').map(row => row.text), ['edited'])
})

test('OpenCode 从回复分支不带之后的独立压缩，下一轮输入也不覆盖此边界', options, async t => {
  const fixture = await setup(t)
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { session: { sessionId } } = await api.action({ action: 'new', cwd: fixture.cwd, defaults: { model: 'test-local/probe' } })
  const watch = await api.observe(sessionId)
  await api.action(prompt(sessionId, randomUUID(), 'before'))
  await watch(state => state.status === 'idle' && state.info.idle && prompts(state).length === 1)
  fixture.reply('## Objective\nTest a branch.\n\n## Work State\n### Completed\n- Read a file.\n\n## Next Move\nCheck the branch.')
  await api.action({ action: 'manage', sessionId, input: { operation: 'compact' } })
  const compacted = await watch(state => state.status === 'idle'
    && state.log.some(entry => entry.update?.sessionUpdate === 'auto_compact_completed'))
  async function fork(state) {
    const turns = acpHistoryTurns(state.log)
    const { session } = await api.action({ action: 'fork', sessionId, turn: 0, turnCount: turns.length, anchor: turns[0].fork })
    const copied = await peer.message.list({ sessionID: session.sessionId, order: 'asc' })
    assert.deepEqual(copied.data.map(row => row.type), ['user', 'assistant', 'idle'])
  }
  await fork(compacted)
  await api.action(prompt(sessionId, randomUUID(), 'after'))
  await fork(await watch(state => state.status === 'idle' && prompts(state).length === 2))
})
