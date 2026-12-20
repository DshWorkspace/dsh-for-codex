import assert from 'node:assert/strict'
import test from 'node:test'
import { observeAcpPermission } from '../src/client/native-acp/permission-view.js'

test('ACP 审批通知保留展示会话和原请求身份，替换与销毁释放旧通知', () => {
  let pending = [{ requestId: 'first' }, { requestId: 'second' }]
  let listener
  const requests = {
    getSnapshot: () => pending,
    subscribe(notify) { listener = notify; return () => { listener = undefined } },
  }
  const published = []
  const removed = []
  const stop = observeAcpPermission(requests, 'grok:same-id', interaction => {
    published.push(interaction)
    return () => removed.push(interaction.key)
  })
  assert.deepEqual(published, [{ sessionId: 'grok:same-id', kind: 'approval', key: 'first', acpPermission: true }])
  pending = [{ requestId: 'first', options: [] }, { requestId: 'second' }]
  listener()
  assert.equal(published.length, 1)
  pending = [{ requestId: 'second' }]
  listener()
  assert.deepEqual(removed, ['first'])
  assert.equal(published.at(-1).key, 'second')
  stop()
  assert.deepEqual(removed, ['first', 'second'])
  assert.equal(listener, undefined)
})

test('只能在原生端处理的提示不遮挡可回答的审批', () => {
  const notice = { requestId: 'native', form: { readOnly: true } }
  let pending = [notice, { requestId: 'web' }]
  let listener, active
  const stop = observeAcpPermission({
    getSnapshot: () => pending,
    subscribe(notify) { listener = notify; return () => {} },
  }, 'grok', interaction => { active = interaction.key })
  assert.equal(active, 'web')
  pending = [notice, { requestId: 'stop', form: { readOnly: true, canStop: true } },
    { requestId: 'decline', form: { readOnly: true, canDecline: true } }]
  listener()
  assert.equal(active, 'decline')
  pending.pop()
  listener()
  assert.equal(active, 'stop')
  pending = [notice]
  listener()
  assert.equal(active, 'native')
  stop()
})
