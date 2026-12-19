import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import * as reference from '@deepseek-ai/dsh-session-reference'
import { formatSessionMarkdown } from '@deepseek-ai/dsh-session-log-export'
import { createAcpFiles, createAcpReferences, findAcpFile } from '../src/host/acp/files.mjs'
import { createAcpHistory } from '../src/host/acp/history.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'
import { AcpQueue, promptBlocks } from '../src/host/acp/turns.mjs'
import { formatAcpMarkdown } from '../src/host/session-markdown.mjs'
import { acpFileBlock } from '../src/shared/acp-files.js'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { createFileReferenceRoute } from '../src/host/file-references.mjs'
import { resolveAcpFileScope } from '../src/host/workspace-paths.mjs'
import { installFileReferences } from '../src/client/native-dsh/file-references.js'
import { readSessionMarkdown } from '../src/client/api.js'
import { createLocalAttachmentStore } from './support/dsh-attachments.mjs'

const source = 'renamed'
const id = 'shared:session'
const owner = { agentId: source, sessionId: id }
const origin = 'http://localhost/'
const caps = { promptCapabilities: { embeddedContext: true } }

function fixture(t, attachments, directory) {
  const session = (sessionId, title, cwd) => ({
    status: 'idle', capabilities: caps, info: { sessionId, title, cwd }, log: [],
  })
  const active = session(id, '会话', '/workspace/a')
  const other = session('other', '另一个会话', '/workspace/a')
  const foreign = session(id, '其他来源', '/workspace/b')
  const snapshots = new Map([[source + ':' + id, active], [source + ':other', other], ['second:' + id, foreign]])
  const snapshot = (agentId, sessionId) => snapshots.get(agentId + ':' + sessionId)
    ?? directory?.records.get(sessionId)?.snapshot
  const agent = agentId => ({ info: sessionId => snapshots.get(agentId + ':' + sessionId)?.info
    ?? directory?.discovered.get(sessionId), ...directory })
  const workspace = (agentId, sessionId) => snapshot(agentId, sessionId)?.info.cwd
  const transfer = createAcpFiles(attachments, workspace, t.signal, (agentId, sessionId, ...args) =>
    findAcpFile(snapshot(agentId, sessionId), agentId, sessionId, ...args))
  const references = createAcpReferences(workspace, t.signal, snapshot, { ...reference,
    render: (snapshot, name, context) => formatAcpMarkdown(snapshot, name, formatSessionMarkdown, context) }, agent)
  const files = { routes: [...transfer.routes, ...references.routes], references: references.references,
    resolve: (agentId, sessionId, receipt) => workspace(agentId, sessionId) && transfer.resolve(agentId, sessionId, receipt) }
  function fetch(input, init) {
    const request = new Request(new URL(input, origin), init)
    const route = files.routes.find(route => route.path === new URL(request.url).pathname && route.methods.includes(request.method))
    assert.ok(route, request.url)
    return route.fetch(request)
  }
  return { active, other, foreign, workspace, snapshots, files, fetch }
}

test('ACP 受管附件只允许同来源同会话签收，历史和队列之外不允许下载，保留二进制内容', async t => {
  await mkdir('.runtime', { recursive: true })
  const cwd = await mkdtemp(join(process.cwd(), '.runtime', 'acp-files-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const { active, files, fetch, snapshots } = fixture(t, await createLocalAttachmentStore(cwd))
  const data = Buffer.from([0, 1, 0xe4, 0x9b, 0x7f, 0xff])
  const upload = target => fetch('api/acp/file-upload?' + new URLSearchParams({ ...target, name: '文件 1.bin' }),
    { method: 'POST', body: data, headers: { 'Content-Type': 'application/octet-stream' } })
  assert.equal((await upload({ ...owner, sessionId: 'unknown' })).status, 404)
  const { value: { file, receiptId } } = await (await upload(owner)).json()
  const submitted = [{ type: 'file', receiptId, uri: 'file:///invalid' }]
  for (const [agentId, sessionId] of [['second', id], [source, 'other']]) {
    await assert.rejects(promptBlocks(submitted, caps, files, agentId, sessionId), { status: 400 })
  }
  const [block] = await promptBlocks(submitted, caps, files, source, id)
  assert.equal(block.type, 'resource_link')
  assert.deepEqual(await readFile(new URL(block.uri)), data)
  const { attachment: { downloadUrl, ...projected } } = acpFileBlock(block)
  assert.deepEqual(projected, file)
  assert.equal((await fetch(downloadUrl)).status, 404)
  active.queue = [{ requestId: 'pending', content: [block] }]
  assert.equal((await fetch(downloadUrl)).status, 200)
  active.log.push({ kind: 'prompt', time: 1, ...active.queue.pop() })
  const result = await fetch(downloadUrl)
  assert.equal(result.status, 200)
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), data)
  assert.equal((await fetch(downloadUrl.replace('agentId=renamed', 'agentId=second'))).status, 404)
  const attachmentMarkdown = await (await fetch('api/acp/session-export?' + new URLSearchParams(owner))).text()
  assert.match(attachmentMarkdown, /文件 1.bin \(6 bytes\)/u)
  active.log[0] = { kind: 'update', time: 2, replay: true, update: { sessionUpdate: 'user_message_chunk', content: block } }
  assert.equal((await fetch(downloadUrl)).status, 200)
  active.log[0] = { kind: 'update', time: 2, replay: true, update: { sessionUpdate: 'user_message', messageId: 'u',
    content: [{ type: 'content', content: block }] } }
  const user = projectAcpEvents(active.log, 'idle', source).find(row => row.event.type === 'user/message')
  const nestedUrl = user.event.data.content[0].attachment.downloadUrl
  const nested = await fetch(nestedUrl)
  assert.equal(nested.status, 200)
  assert.deepEqual(Buffer.from(await nested.arrayBuffer()), data)
  active.log[0].update.sessionUpdate = 'agent_message'
  assert.equal((await fetch(nestedUrl)).status, 404)
  active.log[0].update.sessionUpdate = 'user_message'
  snapshots.delete(source + ':' + id)
  assert.equal((await fetch(downloadUrl)).status, 404)
  await assert.rejects(promptBlocks(submitted, caps, files, source, id), { status: 400 })
})

test('ACP @ 候选和导出经过原生来源路由，内嵌会话引用剔除工具输入输出并拒绝跨来源', async t => {
  const { active, other, foreign, workspace, files, fetch } = fixture(t)
  other.log.push(
    { kind: 'prompt', time: 1, content: [{ type: 'text', text: '早期的提问' }] },
    { kind: 'update', time: 2, update: { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'test', status: 'completed',
      rawInput: { private: '工具参数' }, rawOutput: '工具输出' } },
    { kind: 'update', time: 3, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最后的回答' } } },
  )
  foreign.log = other.log
  const display = source + ':' + id
  const byId = { [display]: active.info, [source + ':other']: { ...other.info, displayTitle: other.info.title },
    ['second:' + id]: { ...foreign.info, displayTitle: foreign.info.title } }
  const remote = { 'remote.fileReferences': {}, 'remote.sessionReferenceResolver': {} }
  const sessions = { list: { getSnapshot: () => ({ byId, ids: Object.keys(byId) }) } }
  const previousMode = globalThis.__DSH_CODEX_WEB_MODE__
  const previousDocument = globalThis.document
  globalThis.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: source }, { id: 'second' }] }
  globalThis.document = { baseURI: origin }
  t.after(() => {
    globalThis.__DSH_CODEX_WEB_MODE__ = previousMode
    globalThis.document = previousDocument
  })
  const scope = wire => resolveAcpFileScope(wire, { workspace })
  const route = createFileReferenceRoute(scope, cwd => ({
    list: query => [{ path: cwd + '/' + query, kind: 'file' }], dispose() {},
  }), t.signal, 'acp')
  files.routes.push(route)
  t.mock.method(globalThis, 'fetch', fetch)
  installFileReferences({ inject(keys, apply) {
    if (keys.includes('remote.fileReferences')) apply({ get: key => remote[key], sessions, effect: effect => t.after(effect()) })
  } }, undefined, true)
  const listings = remote['remote.fileReferences']
  assert.equal((await listings.list(display, 'a.txt')).value[0].path, '/workspace/a/a.txt')
  assert.equal((await listings.list('second:' + id, 'a.txt')).value[0].path, '/workspace/b/a.txt')
  assert.equal((await fetch('api/acp/file-references?cwd=/')).status, 400)
  assert.equal((await fetch('api/acp/file-references?threadId=acp:removed:session&cwd=/')).status, 404)
  const candidates = remote['remote.sessionReferenceResolver']
  const { value } = await candidates.candidates(display, '另一个')
  assert.deepEqual(value.map(item => item.sessionId), [source + ':other'])
  const [{ mention }] = value
  const text = [{ type: 'text', text: mention }]
  const [input, embedded] = await promptBlocks(text, caps, files, source, id)
  assert.deepEqual(input, text[0])
  assert.equal(embedded.type, 'resource')
  assert.equal(reference.decodeSessionReferenceUri(embedded.resource.uri), source + ':other')
  assert.match(embedded.resource.text, /早期的提问[\s\S]*最后的回答/u)
  assert.doesNotMatch(embedded.resource.text, /工具参数|工具输出/u)
  await assert.rejects(promptBlocks(text, caps, files, 'second', id), { status: 400 })
  await assert.rejects(promptBlocks(text, {}, files, source, id), { status: 400 })
  active.capabilities = {}
  assert.deepEqual((await candidates.candidates(display, '另一个')).value, [])
  const markdown = await readSessionMarkdown('acp:' + source + ':other')
  assert.match(markdown, /# 另一个会话[\s\S]*早期的提问[\s\S]*工具参数[\s\S]*工具输出[\s\S]*最后的回答/u)
  other.status = 'opening'
  await assert.rejects(readSessionMarkdown('acp:' + source + ':other'), /未完整载入/u)
})

test('Grok 只拿到最近一页后断线，完整导出和引用须等待整份历史恢复', async t => {
  const { snapshots, files, fetch } = fixture(t)
  const record = new AcpSession({ sessionId: 'long', cwd: '/project' }, () => {})
  const prompt = text => ({ kind: 'prompt', content: [{ type: 'text', text }], time: 1 })
  const tail = [prompt('最新消息')]
  const transport = { signal: t.signal, ready: Promise.resolve({ agentHost: true }),
    async attach(session) {
      session.nativePreview(tail)
      throw new Error('历史前页加载失败')
    } }
  const sync = () => snapshots.set(source + ':long', record.snapshot)
  t.after(record.subscribe(sync))
  await assert.rejects(record.open(transport))
  assert.equal(record.snapshot.status, 'unavailable')
  assert.equal(record.snapshot.log[0].content[0].text, '最新消息')
  const download = () => fetch('api/acp/session-export?agentId=' + source + '&sessionId=long')
  const mention = reference.formatSessionReferenceMention({ sessionId: source + ':long', label: '长会话' })
  const embed = () => promptBlocks([{ type: 'text', text: mention }], caps, files, source, id)
  assert.equal((await download()).status, 409)
  await assert.rejects(embed(), { status: 409 })
  record.applyHistory(transport, [prompt('最早消息'), ...tail])
  assert.match(await (await download()).text(), /最早消息[\s\S]*最新消息/u)
  assert.match((await embed())[1].resource.text, /最早消息[\s\S]*最新消息/u)
})

test('ACP 只读会话在发送引用时才读入，重复引用只读一次，再发按游标刷新，裸 URI 不展开', async t => {
  const capabilities = { ...caps, sessionRead: true }
  const info = { sessionId: 'unread', cwd: '/other', title: '未打开的会话' }
  const discovered = new Map([[info.sessionId, info]])
  const records = new Map()
  const calls = []
  const transport = { ready: Promise.resolve(capabilities), signal: t.signal, agent: {
    async request(method, params) {
      assert.equal(method, '_session/read')
      assert.equal(params.cwd, info.cwd)
      calls.push(params.replayFrom)
      const update = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Round ' + calls.length } }
      history.notify(transport, 'session/update', { sessionId: info.sessionId, update })
      return { cursorId: String(calls.length) }
    },
  } }
  const session = (id, cwd) => {
    assert.equal(id, info.sessionId)
    assert.equal(cwd, info.cwd)
    if (!records.has(id)) records.set(id, new AcpSession(info, () => {}))
    return records.get(id)
  }
  const history = createAcpHistory({ records, discovered, session, connect: () => transport, ownerSignal: t.signal })
  const { files, fetch, active } = fixture(t, undefined, { records, discovered, session, history })
  const candidates = async () => (await fetch('api/acp/session-references', {
    method: 'POST', body: JSON.stringify({ ...owner, ids: [info.sessionId, 'unknown'] }),
  })).json()
  assert.deepEqual(await candidates(), [])
  active.capabilities = capabilities
  const [choice] = await candidates()
  assert.equal(choice.label, info.title)
  assert.equal(records.size, 0)
  const text = value => ({ type: 'text', text: value })
  const send = blocks => promptBlocks(blocks, capabilities, files, source, id, t.signal)
  const bare = text(reference.encodeSessionReferenceUri(choice.sessionId))
  assert.deepEqual(await send([bare]), [bare])
  const input = text(choice.mention)
  await assert.rejects(send([input, text(reference.formatSessionReferenceMention({ sessionId: 'second:other' }))]), { status: 400 })
  assert.equal(calls.length, 0)
  const submitted = await send([input, input])
  assert.equal(submitted.length, 3)
  assert.match(submitted[2].resource.text, /Round 1/u)
  const refreshed = await send([input])
  assert.match(refreshed[1].resource.text, /Round 1[\s\S]*Round 2/u)
  assert.deepEqual(calls, [{ type: 'start' }, { type: 'cursor', cursorId: '1' }])
  assert.equal(records.get(info.sessionId).transport, undefined)
  discovered.clear()
  await assert.rejects(send([input]), { status: 409 })
})

test('Grok 未实现只读更新时，引用失败不启动 load 或 resume，旧快照不会随编辑残留', async t => {
  const capabilities = { ...caps, grok: true, loadSession: true }
  const info = { sessionId: 'old', cwd: '/repo', title: '旧记录' }
  const record = new AcpSession(info, () => {})
  const records = new Map([[info.sessionId, record]])
  const discovered = new Map([[info.sessionId, info]])
  const calls = []
  const transport = { ready: Promise.resolve(capabilities), signal: t.signal, agent: {
    async request(method) {
      calls.push(method)
      throw Object.assign(new Error('not implemented'), { code: -32601 })
    },
  } }
  const session = () => record
  const history = createAcpHistory({ records, discovered, session, connect: () => transport, ownerSignal: t.signal })
  const { files } = fixture(t, undefined, { records, discovered, session, history })
  const prepare = blocks => files.references(source, id, blocks, capabilities, t.signal)
  const mention = reference.formatSessionReferenceMention({ sessionId: source + ':old' })
  const original = { type: 'text', text: mention }
  const context = { type: 'resource', resource: { uri: reference.encodeSessionReferenceUri(source + ':old'), text: 'private' } }
  const file = { type: 'resource_link', uri: 'file:///ok', name: 'keep' }
  const queue = new AcpQueue()
  queue.waiting.push({ requestId: 'waiting', content: [original, file, context] })
  const edit = part => queue.change(record, 'waiting', { kind: 'edit', content: [part] }, prepare)
  await assert.rejects(edit(original), { code: -32601 })
  assert.deepEqual(calls, ['_x.ai/session/updates'])
  assert.deepEqual(queue.waiting[0].content, [original, file, context])
  const replaced = { type: 'text', text: '改为普通文本' }
  await edit(replaced)
  assert.deepEqual(queue.waiting[0].content, [replaced, file])
})

test('编辑重发在回退之前刷新引用，准备时有新消息则不回退，移除引用后只保留普通附件', async t => {
  const capabilities = { ...caps, grok: true }
  const info = { sessionId: id, cwd: '/workspace/a' }
  const record = new AcpSession(info, () => {})
  const records = new Map([[id, record]])
  const calls = []
  const transport = { signal: t.signal, ready: Promise.resolve(capabilities), agent: {
    async request(method, params) {
      calls.push([method, params])
      if (method === '_x.ai/rewind/points') return { rewind_points: [{ prompt_index: 4 }] }
      if (method === '_x.ai/rewind/execute') return { success: true }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      assert.fail(method)
    },
  } }
  const history = createAcpHistory({ records, discovered: new Map([[id, info]]), session: key => records.get(key),
    connect: () => transport, write: (_, work) => work(transport), ownerSignal: t.signal })
  record.useNewSession(transport, {}, capabilities)
  const file = { type: 'resource_link', uri: 'file:///keep.txt', name: 'keep' }
  const embedded = { type: 'resource', resource: { uri: reference.encodeSessionReferenceUri(source + ':other'), text: 'old' } }
  record.update({ sessionUpdate: 'user_message', _meta: { promptIndex: 4 }, content: [{ type: 'text', text: 'old' }, file, embedded] })
  const edit = { ...info, action: 'rewind', text: 'new', turn: 0, turnCount: 1, requestId: 'edit', anchor: { targetPromptIndex: 4 } }
  await assert.rejects(history.action(edit, t.signal, async blocks => {
    record.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'later' } })
    return blocks
  }), { status: 409 })
  assert.deepEqual(calls, [])
  const { files } = fixture(t)
  await history.action(edit, t.signal, blocks => files.references(source, id, blocks, capabilities, t.signal))
  assert.deepEqual(calls.at(-1)[1].prompt, [{ type: 'text', text: 'new' }, file])
})
