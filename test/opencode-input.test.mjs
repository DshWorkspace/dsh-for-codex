import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { acpFileLink } from '../src/host/acp/files.mjs'
import { openCodeQueue, sendOpenCodeInput } from '../src/host/acp/opencode/input.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { createLocalAttachmentStore } from './support/dsh-attachments.mjs'
import { prompt } from './support/acp-agent.mjs'
import { setupOpenCode } from './support/opencode.mjs'

const command = process.env.DSH_OPENCODE_TEST_BIN
const options = { skip: !command, timeout: 30_000 }

test('OpenCode 待发文件也须匹配仓库路径和实际字节，外部 URI、名称或内容不匹配时不能下载', async () => {
  const store = await createLocalAttachmentStore(process.cwd())
  const link = file => acpFileLink(store, 'fixture', 'session', file)
  const input = { name: 'hello.txt', mime: 'text/plain', data: 'YWJj' }
  const queued = file => openCodeQueue([{ type: 'user', id: 'msg_uploaded', payload: { files: [file] } }], new Map(), link)[0].content[0]
  const original = link({ name: input.name, bytes: 3, attachmentId: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
  const file = { ...input, source: { type: 'uri', uri: original.uri } }
  assert.deepEqual(queued(file), original)
  for (const patch of [{ source: { type: 'uri', uri: 'file:///other.txt' } }, { name: '../other.txt' }, { data: 'ZGVm' }]) {
    const part = queued({ ...file, ...patch })
    assert.equal(part.type, 'text')
    assert.equal(part._meta, undefined)
  }
})

test('OpenCode 斜杠技能兼容正文技能，普通路径和计划任务不触发技能', async t => {
  const record = { info: { sessionId: 'ses' }, nativeInputs: new Map() }
  const settings = { availableCommands: [{ name: 'demo', skill: true }, { name: 'compact' }],
    skills: new Map([['demo', 'id-demo'], ['other', 'id-other']]) }
  const client = { session: { prompt: value => value } }
  const send = (text, scheduled) => sendOpenCodeInput(client, record,
    { requestId: randomUUID(), content: [{ type: 'text', text }], scheduled }, false, settings, t.signal)
  const response = await send('/demo run $other and $other')
  assert.equal(response.text, 'run $other and $other')
  assert.deepEqual(response.skills, [{ id: 'id-demo' }, { id: 'id-other', mention: { start: 4, end: 10, text: '$other' } }])
  assert.equal((await send('read /demo or $other-version')).skills, undefined)
  const scheduled = await send('/demo $other', true)
  assert.equal(scheduled.text, '/demo $other')
  assert.equal(scheduled.skills, undefined)
})

test('OpenCode 句中选用多个技能交给原生模型，重新载入不重复显示标记', options, async t => {
  const fixture = await setupOpenCode(t, command)
  const names = ['test-alpha', 'test-beta']
  for (const name of names) {
    const dir = join(fixture.cwd, '.opencode', 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: sample\n---\nprivate-token-' + name + '\n')
  }
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { session: { sessionId } } = await api.action({ action: 'new', cwd: fixture.cwd })
  const watch = await api.observe(sessionId)
  await watch(state => names.every(name => state.commands.some(row => row.skill && row.name === name)))
  const text = '先用 $test-alpha 再用 $test-beta 汇总'
  await api.action(prompt(sessionId, randomUUID(), text))
  await watch(state => state.status === 'idle' && state.info.idle)
  const { data } = await peer.message.list({ sessionID: sessionId, order: 'asc' })
  const user = data.find(row => row.type === 'user')
  assert.equal(user.text, text)
  assert.deepEqual(user.skills.map(skill => skill.name), names)
  for (const { name, mention } of user.skills) {
    assert.equal(text.slice(mention.start, mention.end), '$' + name)
    assert.ok(fixture.requests.some(request => JSON.stringify(request.messages).includes('private-token-' + name)))
  }
  await fixture.stopHost()
  const reload = await (await fixture.open()).observe(sessionId)
  const state = await reload(row => row.status === 'idle' && row.log.length)
  assert.deepEqual(acpHistoryTurns(state.log)[0].content, [{ type: 'text', text }])
  assert.ok(!JSON.stringify(state).includes('private-token-'))
})

test('OpenCode 重启后仍能下载并编辑重发原文件，附件丢失时保留原生历史', options, async t => {
  const fixture = await setupOpenCode(t, command)
  const api = await fixture.open()
  const peer = await fixture.peer()
  const { session: { sessionId } } = await api.action({ action: 'new', cwd: fixture.cwd })
  const native = { sessionID: sessionId }
  const query = { agentId: 'fixture', sessionId, name: '例子 #1.txt' }
  const body = 'original attachment content'
  const { value } = await (await api.fetch('file-upload', query, {
    method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' },
  })).json()
  const input = prompt(sessionId, randomUUID(), 'read')
  input.content.push({ type: 'file', receiptId: value.receiptId })
  const watch = await api.observe(sessionId)
  await api.action(input)
  await watch(state => state.status === 'idle' && state.info.idle)
  await fixture.stopHost()
  const host = await fixture.open()
  const next = await host.observe(sessionId)
  const state = await next(row => row.status === 'idle' && row.log.length)
  const [turn] = acpHistoryTurns(state.log)
  assert.deepEqual(turn.content[1]._meta['dsh/file'].file, value.file)
  const download = { ...query, attachmentId: value.file.attachmentId }
  assert.equal(await (await host.fetch('file-download', download)).text(), body)
  assert.equal((await host.fetch('file-download', { ...download, sessionId: 'unknown' })).status, 404)
  const edit = { action: 'rewind', sessionId, turn: 0, turnCount: 1, anchor: turn.rewind, headTurnId: turn.headTurnId,
    text: 'read again', requestId: randomUUID() }
  const path = fileURLToPath(turn.content[1].uri)
  assert.ok(path.startsWith(fixture.dir + sep))
  const moved = join(fixture.dir, 'unavailable')
  await rename(path, moved)
  assert.match((await host.action(edit, 409)).error, /附件/)
  assert.equal((await peer.session.get(native)).revert, undefined)
  assert.equal((await peer.message.list(native)).data[0].id, turn.headTurnId)
  await rename(moved, path)
  const before = fixture.requests.length
  await host.action(edit)
  await next(row => row.status === 'idle' && row.log.some(entry => entry.requestId === edit.requestId))
  await peer.experimental.session.wait(native)
  const { data } = await peer.message.list(native)
  const users = data.filter(row => row.type === 'user')
  assert.equal(users.length, 1)
  assert.equal(users[0].text, edit.text)
  assert.equal(Buffer.from(users[0].files[0].data, 'base64').toString(), body)
  assert.ok(fixture.requests.slice(before).some(request => JSON.stringify(request.messages).includes(body)))
})
