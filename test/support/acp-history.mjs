import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AcpSession } from '../../src/host/acp/session.mjs'
import { createAcpHistory } from '../../src/host/acp/history.mjs'

export const cwd = '/workspace'
export const sessionId = 'same-id'
export const info = { sessionId, cwd }
export const chunk = (role, text, messageId, _meta) => ({
  sessionUpdate: role + '_message_chunk', messageId, content: { type: 'text', text }, _meta,
})
export function fixture(capabilities, respond) {
  const controller = new AbortController()
  const { signal } = controller
  const calls = []
  const record = new AcpSession(info, () => {})
  const records = new Map([[sessionId, record]])
  const discovered = new Map([[sessionId, info]])
  const transport = { signal, ready: Promise.resolve(capabilities), agent: {
    async request(method, params) {
      calls.push([method, params])
      return respond(method, params, update => history.notify(transport, 'session/update', { sessionId: params.sessionId ?? sessionId, update }))
    },
  } }
  const history = createAcpHistory({ records, discovered, session: id => records.get(id),
    connect: () => transport, write: (_, operation) => operation(transport), ownerSignal: signal })
  return { history, record, transport, calls, records, discovered, controller,
    act: (action, fields) => history.action({ ...info, action, ...fields }, signal) }
}

export async function terminal(t, respond = () => ({})) {
  const f = fixture({ antigravity: true, loadSession: true, sessionCapabilities: { list: {}, close: {} } }, respond)
  await mkdir('.runtime', { recursive: true })
  const home = await mkdtemp(join(process.cwd(), '.runtime/agy-history-'))
  f.transport.antigravityHome = home
  const logs = join(home, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await mkdir(join(home, 'presence'))
  t.after(async () => {
    f.controller.abort()
    await rm(home, { recursive: true, force: true })
  })
  return { ...f, file: join(logs, 'transcript.jsonl'), full: join(logs, 'transcript_full.jsonl'),
    lock: join(home, 'presence', sessionId + '.lock') }
}

export function step(index, type, content, extra) {
  return JSON.stringify({ step_index: index, type, status: 'DONE', created_at: new Date(1700000000000 + index * 1000).toISOString(),
    content, ...extra }) + '\n'
}

export function input(index, text) {
  return step(index, 'USER_INPUT', '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>')
}

export function untilLog(record, matches) {
  return new Promise(resolve => {
    function check() {
      if (!matches(record.snapshot.log)) return
      unsubscribe()
      resolve()
    }
    const unsubscribe = record.subscribe(check)
    check()
  })
}

export function background(index) {
  return step(index, 'GENERIC', 'Created At: 2026-12-17T03:06:04+08:00\nTool is running as a background task with task id: '
    + sessionId + '/task-' + index + '\nTask Description: command', { status: 'RUNNING' })
}

export function notification(index, sender, content) {
  return step(index, 'SYSTEM_MESSAGE', 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n'
    + '[Message] timestamp=2026-12-16T19:14:30Z sender=' + sender + ' priority=MESSAGE_PRIORITY_HIGH content='
    + content + '\n</SYSTEM_MESSAGE>', { source: 'SYSTEM' })
}
