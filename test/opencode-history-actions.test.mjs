import assert from 'node:assert/strict'
import test from 'node:test'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { attachAcpHistory } from '../src/client/native-acp/history.js'
import { mutateHistory } from '../src/host/acp/history-actions.mjs'
import { projectOpenCodeMessages } from '../src/host/acp/opencode/history.mjs'
import { changeOpenCodeSession } from '../src/host/acp/opencode/sessions.mjs'
import { AcpSession } from '../src/host/acp/session.mjs'

const capabilities = { opencode: true, sessionCapabilities: { rewind: {} } }
const info = { sessionId: 'ses_example', cwd: '/workspace' }

function history(tip) {
  return projectOpenCodeMessages([
    { type: 'user', id: 'msg_user', text: 'original', time: { created: 1 } },
    { type: 'assistant', id: 'msg_reply', content: [{ type: 'text', text: 'answer' }], time: { created: 2, completed: 3 } },
    { type: 'idle', id: tip, outcome: 'succeeded', time: { created: 4 } },
  ])
}

async function setup(t, log) {
  const record = new AcpSession(info, () => {})
  const live = { start() {}, queue: [], interactions: [], tasks: [], send() { throw new Error('private-provider-response') } }
  const transport = { signal: t.signal, ready: capabilities, attach: () => ({ log, live }),
    read: () => log, agent: { request: assert.fail } }
  await record.open(transport)
  return { record, transport }
}

test('OpenCode 编辑和回退均保留打开时的原生末端，重读发现变更时不请求回退', async t => {
  const log = history('msg_old')
  const entries = projectAcpEvents(log, 'idle', 'fixture')
  const binding = { session: {}, eventSource: { getSnapshot: () => ({ entries }) } }
  const { record, transport } = await setup(t, log)
  transport.read = () => history('msg_new')
  const action = (action, body) => mutateHistory(transport, record, { action, ...body }, t.signal)
  attachAcpHistory(binding, { getSnapshot: () => capabilities }, action, () => {})(log)
  const user = entries.find(({ event }) => event.type === 'user/message').event
  const reply = entries.find(({ event }) => event.type === 'assistant/message').event
  const edit = binding.session.editableInput(1, user.seq).beforeTurnId
  const revert = binding.session.finishedTurnOfReply(reply.data.message.id)
  assert.equal(edit.headTurnId, 'msg_old')
  assert.deepEqual(revert, edit)
  await assert.rejects(binding.session.rewindHistory(revert), /历史已变化/)
  await assert.rejects(binding.session.rewindHistory(edit, 'edited', 'req'), /历史已变化/)
})

test('OpenCode 暂存后其他端变更末端、覆盖暂存点或新增待发项时不能提交回退', async t => {
  const params = { ...info, cursorId: 'msg_user', nativeHeadId: 'msg_old' }
  for (const change of ['head', 'stage', 'queue', 'pending']) {
    let staged = false
    const expected = { messageID: params.cursorId, files: [] }
    const client = {
      session: {
        get: () => ({ id: info.sessionId, location: { directory: info.cwd },
          revert: staged ? change === 'stage' ? { ...expected, snapshot: 'files' } : expected : undefined }),
        active: () => ({}),
        inbox: { list: () => change === 'pending' || (staged && change === 'queue') ? [{ type: 'compaction' }] : [] },
        revert: { stage() { staged = true; return expected }, commit: assert.fail, clear: assert.fail },
      },
      message: { list: () => ({ data: [{ id: change === 'head' ? 'msg_new' : params.nativeHeadId }] }) },
    }
    await assert.rejects(changeOpenCodeSession(client, '_session/rewind', params, t.signal),
      change === 'pending' ? /待发/ : /未提交回退/)
    assert.equal(staged, change !== 'pending')
  }
})

test('OpenCode 编辑重发先拦截原生重复提交，回退后的发送异常明确告知状态且不泄露原生诊断', async t => {
  const log = history('msg_old')
  const { record, transport } = await setup(t, log)
  const body = { action: 'rewind', turn: 0, turnCount: 1, anchor: { cursorId: 'msg_user' }, headTurnId: 'msg_old',
    text: 'edited', requestId: 'req' }
  await assert.rejects(mutateHistory(transport, record, { ...body, requestId: 'msg_user' }, t.signal), /已收到/)
  assert.equal(record.snapshot.log.length, log.length)
  transport.agent.request = () => ({ rewound: true })
  await assert.rejects(mutateHistory(transport, record, body, t.signal), error => {
    assert.match(error.message, /历史已回退/)
    assert.doesNotMatch(error.message, /private-provider-response/)
    return true
  })
  assert.deepEqual(record.snapshot.log, [])
})
