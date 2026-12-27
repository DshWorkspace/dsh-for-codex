import assert from 'node:assert/strict'
import test from 'node:test'
import { OpenCode } from '@opencode/client'
import { openCodeInteractions } from '../src/host/acp/opencode/interactions.mjs'

const sessionID = 'ses_a'
const permission = { sessionID, id: 'per_1', action: 'bash', resources: ['npm test'],
  source: { type: 'tool', messageID: 'msg_1', id: 'call_1' }, metadata: { auth: 'private' } }
const form = { id: 'frm_1', sessionID, title: '选择', fields: [{ key: 'confirm', type: 'boolean', required: true }] }
const submit = content => ({ action: 'accept', content })

function fixture(permissions, forms, reply) {
  const owner = new AbortController()
  const writes = []
  let refreshes = 0
  const client = OpenCode.make({ baseUrl: 'http://localhost', async fetch(url, init) {
    assert.equal(init.signal, owner.signal)
    const route = url.pathname.replace('/api/session/' + sessionID + '/', '')
    if (init.method === 'GET') {
      assert.ok(['permission', 'form'].includes(route))
      return Response.json({ data: route === 'permission' ? permissions : forms })
    }
    writes.push([init.method, route, init.body && JSON.parse(init.body)])
    return await reply?.() ?? new Response(null, { status: 204 })
  } })
  const refresh = async () => { refreshes++ }
  return { owner, writes, get refreshes() { return refreshes },
    list: () => openCodeInteractions(client, sessionID, owner.signal, refresh) }
}

test('OpenCode 审批按会话与请求 ID 应答，只有原生提供保存范围时才允许保存规则', async () => {
  const api = fixture([permission, { ...permission, sessionID: 'ses_other', id: 'per_other' },
    { ...permission, id: 'per_2', save: ['npm test *'] }, { ...permission, id: 'per_3' },
    { ...permission, id: 'per_4' }], [{ ...form, sessionID: 'global' }])
  const cards = await api.list()
  assert.deepEqual(cards.map(item => item.view.requestId), ['per_1', 'per_2', 'per_3', 'per_4'])
  const [once, always, reject, cancel] = cards
  assert.doesNotMatch(JSON.stringify(once.view), /private/)
  assert.equal(once.view.toolCall.toolCallId, 'msg_1:call_1')
  assert.deepEqual(once.view.toolCall.rawInput.resources, ['npm test'])
  assert.deepEqual(always.view.toolCall.rawInput.save, ['npm test *'])
  await assert.rejects(once.answer('always'), { status: 400 })
  await assert.rejects(once.answer(undefined, submit({})), { status: 400 })
  await once.answer('allow')
  await always.answer('always')
  await reject.answer('deny')
  await cancel.answer()
  assert.equal(api.refreshes, 4)
  assert.deepEqual(api.writes, ['once', 'always', 'reject', 'reject'].map((decision, i) =>
    ['POST', 'permission/per_' + (i + 1) + '/reply', { decision }]))
})

test('OpenCode 文件审批沿用工具差异，审批目标变化时旧卡片不可提交', async () => {
  const patch = '@@ -1 +1 @@\n-before\n+after'
  const requests = [{ ...permission, action: 'edit', resources: ['a.js'],
    metadata: { files: [{ file: 'a.js', patch, secret: 'private' }] } }]
  const api = fixture(requests, [])
  const [first] = await api.list()
  assert.deepEqual(first.view.toolCall.content, [{ type: 'diff', path: 'a.js', patch: { format: 'git_patch', text: patch } }])
  requests[0] = { ...requests[0], resources: ['b.js'], metadata: undefined }
  const [next] = await api.list()
  await assert.rejects(first.answer('allow'), { status: 409 })
  assert.deepEqual(next.view.toolCall.rawInput.resources, ['b.js'])
  assert.deepEqual(api.writes, [])
})

test('OpenCode 重复清单、两端点击和原生撤销均不能让旧卡片重复应答', async () => {
  const requests = [permission]
  const gate = Promise.withResolvers()
  const api = fixture(requests, [form], () => gate.promise)
  const [first, cancelled] = await api.list()
  const sending = first.answer('allow')
  const [second] = await api.list()
  await assert.rejects(second.answer('deny'), { status: 409 })
  gate.resolve()
  await sending
  await assert.rejects(first.answer('allow'), { status: 409 })
  requests.length = 0
  await api.list()
  await assert.rejects(second.answer('allow'), { status: 409 })
  api.owner.abort()
  await assert.rejects(cancelled.answer(undefined, { action: 'cancel' }), { status: 409 })
  assert.equal(api.writes.length, 1)
  assert.equal(api.refreshes, 1)
})

test('OpenCode 问答保留原字段、选项值和自定义回答，必填、未知字段与数值范围复用表单校验', async () => {
  const options = [{ label: '同名', value: 'a' }, { label: '同名', value: 'b' }]
  const fields = [
    { key: 'q0', title: '单选', type: 'string', options, custom: true, default: '示例' },
    { key: 'q1', title: '多选', type: 'multiselect', options, custom: true, minItems: 2, maxItems: 2 },
    { key: 'q2', type: 'string', options, required: true },
    { key: 'text', type: 'string', required: true },
    { key: 'count', type: 'integer', maximum: 4, default: 2 },
    { key: 'flag', type: 'boolean' },
  ]
  const api = fixture([], [{ ...form, fields, metadata: { key: 'private' } }])
  const [card] = await api.list()
  assert.equal(card.view.form.fields.find(item => item.name === 'count').default, 2)
  assert.equal(card.view.form.fields.find(item => item.name === 'q0_custom').default, '示例')
  assert.equal(card.view.form.fields[0].options[1].value, 'b')
  assert.doesNotMatch(JSON.stringify(card.view), /private/)
  const answer = { q0_custom: '自定义', q1: ['b'], q1_custom: '另一个', q2: 'a', text: 'yes', count: 3, flag: false }
  for (const patch of [{ q0: 'a' }, { q2: 'unknown' }, { count: 4.5 }, { text: '' }, { extra: 123 },
    { q1: ['a', 'b'] }, { q1_custom: 'b' }]) {
    await assert.rejects(card.answer(undefined, submit({ ...answer, ...patch })), { status: 400 })
  }
  await card.answer(undefined, submit(answer))
  assert.deepEqual(api.writes, [['POST', 'form/frm_1/reply', { answer: {
    q0: '自定义', q1: ['b', '另一个'], q2: 'a', text: 'yes', count: 3, flag: false,
  } }]])
  assert.equal(api.refreshes, 1)
})

test('OpenCode 不能无损呈现的表单只提示去原生处理，不暴露隐藏信息或代答', async () => {
  const unsupported = [
    { type: 'external', url: 'https://private' },
    { type: 'string', hidden: true, default: 'private' },
    { type: 'string', when: [{ key: 'confirm', op: 'eq', value: true }] },
    { type: 'string', pattern: '[abc]' },
  ].map((field, index) => ({ ...form, id: 'frm_' + index, fields: [...form.fields, { ...field, key: 'other' }] }))
  const api = fixture([], unsupported)
  const cards = await api.list()
  for (const card of cards) {
    assert.equal(card.view.form.readOnly, true)
    assert.match(card.view.form.message, /OpenCode/)
    assert.doesNotMatch(JSON.stringify(card.view), /private/)
    await assert.rejects(card.answer(undefined, submit({ confirm: true })), { status: 409 })
  }
  assert.deepEqual(api.writes, [])
})

test('OpenCode 过期审批或表单立即拉取清单，校验失败可纠正，明确取消时调用原生取消', async () => {
  const errors = [['PermissionNotFoundError', 404], ['FormAlreadySettledError', 409], ['FormInvalidAnswerError', 400]]
  const api = fixture([permission], [form, { ...form, id: 'frm_2' }], () => {
    if (!errors.length) return
    const [_tag, status] = errors.shift()
    return Response.json({ _tag, message: 'private' }, { status })
  })
  const [once, stale, correct] = await api.list()
  await assert.rejects(once.answer('allow'), { status: 409 })
  await assert.rejects(stale.answer(undefined, { action: 'decline' }), { status: 409 })
  await assert.rejects(correct.answer(undefined, submit({ confirm: false })), { status: 400 })
  assert.equal(api.refreshes, 2)
  await correct.answer(undefined, { action: 'cancel' })
  assert.equal(api.refreshes, 3)
  assert.deepEqual(api.writes.at(-1), ['DELETE', 'form/frm_2', undefined])
})
