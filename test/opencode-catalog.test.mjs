import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setupOpenCode } from './support/opencode.mjs'

const command = process.env.DSH_OPENCODE_TEST_BIN

test('OpenCode 未打开会话按目录恢复审批和问答，另一端作答时只更新等待类型', {
  skip: !command, timeout: 30_000,
}, async t => {
  const fixture = await setupOpenCode(t, command)
  await fixture.cli('service', 'start')
  const peer = await fixture.peer()
  const other = join(fixture.dir, 'other')
  await mkdir(other)
  const secret = 'private-request-details'
  const create = directory => peer.session.create({ location: { directory }, title: 'Test',
    permissions: [{ action: 'verify', resource: '*', effect: 'ask' }] })
  const { id: sessionID } = await create(fixture.cwd)
  const { id: second } = await create(other)
  const { id: child } = await peer.session.create({ parentID: sessionID, title: 'Child' })
  const permission = await peer.permission.create({ sessionID, action: 'verify', resources: [secret] })
  const ask = sessionID => peer.session.form.create({ sessionID, title: secret,
    fields: [{ type: 'boolean', key: 'ok', required: true }] })
  const existing = await ask(second)
  const childForm = await ask(child)
  const api = await fixture.open()
  const states = sessions => {
    assert.ok(!JSON.stringify(sessions).includes(secret))
    assert.equal(sessions.find(row => row.sessionId === child).webWaiting, undefined)
    return [sessionID, second].map(id => sessions.find(row => row.sessionId === id)?.webWaiting)
  }
  assert.deepEqual(states(api.sessions), ['approval', 'question'])

  const stream = await api.fetch('watch', { agentId: 'fixture', catalog: '1' }, { signal: t.signal })
  const reader = stream.body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  const refresh = async () => {
    const { value } = await reader.read()
    assert.match(new TextDecoder().decode(value), /^data: /)
    return states((await api.list()).sessions)
  }
  await refresh()
  const form = await ask(sessionID)
  assert.deepEqual(await refresh(), ['question', 'question'])
  await peer.session.form.cancel({ sessionID, formID: form.id })
  assert.deepEqual(await refresh(), ['approval', 'question'])
  await peer.permission.reply({ sessionID, requestID: permission.id, decision: 'once' })
  assert.deepEqual(await refresh(), [undefined, 'question'])
  await peer.session.form.reply({ sessionID: second, formID: existing.id, answer: { ok: true } })
  assert.deepEqual(await refresh(), [undefined, undefined])

  const follow = await api.observe(child)
  const waiting = await follow(state => state.permissions.some(row => row.requestId === childForm.id))
  assert.equal(waiting.permissions[0].form.readOnly, true)
  assert.match(waiting.permissions[0].form.message, /子会话.*OpenCode/)
  await peer.session.form.cancel({ sessionID: child, formID: childForm.id })
  await follow(state => state.permissions.length === 0)

  // 刚新建的草稿可能在首次刷新目录前就从终端删除。
  const { session } = await api.action({ action: 'new', cwd: fixture.cwd })
  await peer.session.remove({ sessionID: session.sessionId })
  assert.ok(!(await api.list()).sessions.some(row => row.sessionId === session.sessionId))
})
