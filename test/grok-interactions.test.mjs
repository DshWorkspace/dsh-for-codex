import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { id, setup } from './support/grok-agent-host.mjs'

test('Grok 网页审批展示目标，按原生查询回答允许、拒绝和取消', { timeout: 8000 }, async t => {
  const search = { args: { searchTerm: 'test query', toolCallId: 'search' } }
  const fetch = { args: { url: 'https://example.org/page', toolCallId: 'fetch' } }
  const cases = [
    [{ webSearchRequestQuery: search }, 'allow', { webSearchRequestResponse: { approved: {} } }],
    [{ id: 1, webSearchRequestQuery: search }, 'deny', { id: 1, webSearchRequestResponse: { rejected: { decline: 1 } } }],
    [{ id: 2, webSearchRequestQuery: search }, undefined, { id: 2, webSearchRequestResponse: { rejected: { decline: 2 } } }],
    [{ id: 3, webSearchRequestQuery: { ...search, xSearch: true } }, 'allow', { id: 3, webSearchRequestResponse: { approved: {} } }],
    [{ id: 4, webFetchRequestQuery: fetch }, 'allow', { id: 4, webFetchRequestResponse: { approved: {} } }],
    [{ id: 5, webFetchRequestQuery: fetch }, undefined, { id: 5, webFetchRequestResponse: { rejected: {} } }],
  ]
  const pending = cases.map(([interactionQuery], i) => ({ interactionId: 'external:' + i, turnId: 'external', interactionQuery }))
  const { watch, action, requests, push } = await setup(t, { interactions: [pending[0]] })
  const next = await watch(id)
  for (const [index, [interactionQuery, optionId, interactionResponse]] of cases.entries()) {
    const { interactionId } = pending[index]
    if (index) push('WatchSessionInteractions', { state: { interactions: [pending[index]] } })
    const { permissions: [card] } = await next(state => state.permissions.length)
    assert.equal(card.form, undefined)
    assert.deepEqual(card.options.map(option => option.optionId), ['allow', 'deny'])
    const web = interactionQuery.webSearchRequestQuery
    assert.match(card.toolCall.title, web ? web.xSearch ? /XSearch/ : /WebSearch/ : /WebFetch/)
    assert.equal(card.toolCall.toolCallId, web ? 'search' : 'fetch')
    assert.deepEqual(card.toolCall.rawInput, web ? { query: 'test query' } : { url: fetch.args.url })
    const reply = { action: 'permission', sessionId: id, requestId: card.requestId }
    await action({ ...reply, optionId: 'unknown' }, 400)
    await action({ ...reply, optionId })
    await next(state => !state.permissions.length)
    assert.deepEqual(requests.filter(req => req.method === 'RespondToInteraction').at(-1).params,
      { sessionId: id, interactionId, interactionResponse })
  }
  assert.equal(requests.filter(req => req.method === 'RespondToInteraction').length, cases.length)
})

test('Grok 未识别的交互只提示原生处理，不接受网页代答', { timeout: 8000 }, async t => {
  const unknown = { interactionId: 'other', interactionQuery: { futureRequestQuery: {} } }
  const { watch, action, requests, push } = await setup(t, { interactions: [unknown] })
  const next = await watch(id)
  const { permissions: [card] } = await next(state => state.permissions.length)
  assert.equal(card.form.serverName, 'Grok')
  assert.equal(card.form.readOnly, true)
  assert.match(card.form.message, /原生客户端/)
  await action({ action: 'permission', sessionId: id, requestId: card.requestId, optionId: 'allow' }, 409)
  assert.equal(requests.some(req => req.method === 'RespondToInteraction'), false)
  push('WatchSessionInteractions', { state: {} })
  await next(state => !state.permissions.length)
})

async function approvals(t, questions, options) {
  const interactions = questions.map((question, index) =>
    ({ interactionId: 'request-' + index, turnId: 'external', ...question }))
  const api = await setup(t, { interactions, keepInteractions: true, ...options })
  const next = await api.watch(id)
  const { permissions } = await next(state => state.permissions.length === questions.length && state.log.length >= 3)
  const reply = (index, fields, status) => api.action({
    action: 'permission', sessionId: id, requestId: permissions[index].requestId, ...fields,
  }, status)
  const responses = () => api.requests.filter(item => item.method === 'RespondToInteraction').map(item => item.params)
  const replace = items => api.push('WatchSessionInteractions', { state: { interactions: items } })
  return { ...api, permissions, next, reply, responses, interactions, replace }
}

test('Grok 七类执行审批保留实际目标，只可决定本次，重复清单与重复点击不会重复发送', { timeout: 7000 }, async t => {
  const operations = [
    { shell: { command: 'pwd', workingDirectory: '/work' } },
    { read: { path: '/work/a' } },
    { write: { path: '/work/b', before: 'a', after: 'b' } },
    { delete: { path: '/work/c' } },
    { mcp: { name: 'docs', toolName: 'lookup', providerIdentifier: 'docs-id' } },
    { task: { description: 'review tests' } },
    { tool: { toolName: 'Preview', title: 'preview file' } },
  ]
  const { permissions, reply, responses, replace, interactions, next } = await approvals(t,
    operations.map(operation => ({ execApproval: { toolCallId: 'tool', operation } })))
  const targets = ['pwd', '/work/a', '/work/b', '/work/c', 'lookup', 'review tests', 'preview file']
  for (const [index, card] of permissions.entries()) {
    assert.ok(card.toolCall.title)
    assert.ok(JSON.stringify(card.toolCall).includes(targets[index]))
    assert.deepEqual(card.options.map(item => item.optionId), ['allow', 'deny'])
    await reply(index, { optionId: 'allow' })
  }
  assert.equal(permissions[2].toolCall.content[0].newText, 'b')
  assert.match(JSON.stringify(permissions[4].toolCall), /docs/)
  replace(interactions.slice(1))
  await next(state => state.permissions.length === operations.length - 1)
  await reply(0, { optionId: 'deny' }, 409)
  await reply(1, { optionId: 'deny' }, 409)
  assert.deepEqual(responses().map(item => item.execApproval), operations.map(() => ({ approved: true })))
})

test('Grok 图像与模式沿用工具审批和原始参数，问答按 ID 区分重名问题和选项，计划保留反馈', { timeout: 7000 }, async t => {
  const image = { description: 'a tree', filePath: 'tree.png', referenceImagePaths: ['ref.png'], aspectRatio: '1:1' }
  const question = { prompt: '同名', options: [{ label: '同名', id: 'a' }, { label: '同名', id: 'b' }] }
  const queries = [
    { generateImageRequestQuery: { toolCallId: 'image', args: image } },
    { switchModeRequestQuery: { args: { targetModeId: 'plan', toolCallId: 'mode', explanation: 'review' } } },
    { askQuestionInteractionQuery: { args: { questions: [
      { ...question, id: 'q1' }, { ...question, id: 'q2', allowMultiple: true },
    ] } } },
    { createPlanRequestQuery: { args: { plan: 'plan' } } },
  ]
  const { reply, permissions, responses } = await approvals(t, queries.map((query, index) =>
    ({ interactionQuery: { id: 10 + index, ...query } })))
  assert.deepEqual(permissions[0].toolCall?.rawInput, image)
  assert.equal(permissions[1].toolCall.toolCallId, 'mode')
  assert.equal(permissions[1].permission.description, 'review')
  assert.equal(permissions[2].form.fields[0].options[1].value, 'b')
  const form = content => ({ answer: { action: 'accept', content } })
  await reply(0, { optionId: 'allow', answer: { description: 'other' } })
  await reply(1, {})
  await reply(2, form({ q0: 'unknown' }), 400)
  await reply(2, form({ q0: 'b', q1: ['a', 'b'], note1: 'more' }))
  await reply(3, form({ decision: 'cancelled', feedback: 'revise' }))
  assert.deepEqual(responses().map(item => item.interactionResponse), [
    { id: 10, generateImageRequestResponse: { approved: { description: image.description } } },
    { id: 11, switchModeRequestResponse: { rejected: {} } },
    { id: 12, askQuestionInteractionResponse: { result: { success: { answers: [
      { questionId: 'q1', selectedOptionIds: ['b'] },
      { questionId: 'q2', selectedOptionIds: ['a', 'b'], freeformText: 'more' },
    ] } } } },
    { id: 13, createPlanRequestResponse: { result: { error: { error: 'revise' } } } },
  ])
})

test('Grok 损坏的表单不会拖断订阅，MCP 表单、URL、取消和拒绝按原生类型应答', { timeout: 5000 }, async t => {
  const form = requestedSchemaJson => ({ mcpElicitation: { serverName: 'docs', elicitation: { requestedSchemaJson } } })
  const { permissions, reply, responses } = await approvals(t, [
    form('{'), form(JSON.stringify({ type: 'object', properties: { name: { type: 'string' } } })),
    { mcpElicitation: { serverName: 'docs', url: { url: 'https://example.org/auth', elicitationId: 'url' } } },
  ])
  assert.ok(permissions[0].form.error)
  assert.equal(permissions[2].form.url, 'https://example.org/auth')
  await reply(0, { answer: { action: 'accept', content: {} } }, 400)
  await reply(0, { answer: { action: 'cancel' } })
  await reply(1, { answer: { action: 'accept', content: { name: 'abc' } } })
  await reply(2, { answer: { action: 'decline' } })
  assert.deepEqual(responses().map(item => item.mcpElicitation),
    [{ action: 3 }, { action: 1, content: { name: 'abc' } }, { action: 2 }])
})

test('Grok 原生执行类交互不伪造成功，按协议拒绝，停止只命中所属轮次', { timeout: 7000 }, async t => {
  const types = ['connectScmRequestQuery', 'prManagementRequestQuery', 'setupVmEnvironmentArgs', 'replaceEnvArgs', 'futureQuery']
  const { permissions, reply, requests, responses, next, push } = await approvals(t, types.map((type, index) =>
    ({ interactionQuery: { id: index + 1, [type]: {} } })))
  for (const [index, { form }] of permissions.entries()) {
    assert.equal(form.serverName, 'Grok')
    assert.equal(form.canStop, true)
    assert.ok(form.message.includes(['连接代码托管服务', '管理拉取请求', '设置虚拟机环境', '替换环境', 'futureQuery'][index]))
    assert.equal(form.canDecline, index < 2)
    await reply(index, { optionId: 'allow' }, 409)
  }
  const decline = { answer: { action: 'decline' } }
  const stop = { answer: { action: 'stop' } }
  await reply(0, decline)
  await reply(1, decline)
  await reply(2, decline, 409)
  await reply(3, stop)
  assert.deepEqual(responses().map(item => item.interactionResponse), [
    { id: 1, connectScmRequestResponse: { rejected: {} } },
    { id: 2, prManagementResult: { rejected: {} } },
  ])
  push('AttachSession', { turnStarted: { turnId: 'another' } })
  push('AttachSession', { interactionUpdate: { textDelta: { text: 'next turn' } } })
  await next(state => state.log.some(item => item.update?.content?.text === 'next turn'))
  await reply(4, stop, 409)
  assert.deepEqual(requests.filter(item => item.method === 'InterruptTurn').map(item => item.params),
    [{ sessionId: id, turnId: 'external' }])
})

const mcpAuth = { interactionQuery: { id: 7, mcpAuthRequestQuery: { args: { serverIdentifier: 'docs-id' } } } }
const mcpLogin = { answer: { action: 'login' } }
const mcpContinue = { answer: { action: 'accept' } }
const mcpFixture = () => ({
  servers: [{ name: 'docs', serverIdentifier: 'docs-id', needsSignIn: {} }], url: 'https://example.org/login',
})

test('Grok MCP 登录只交付授权链接给发起端，收到 signedIn 并核对服务后才确认原请求', { timeout: 6500 }, async t => {
  const mcp = mcpFixture()
  const { permissions, reply, responses, requests, push, watches, interactions, replace, next } = await approvals(t, [mcpAuth], { mcp })
  assert.equal(permissions[0].form.mode, 'login')
  await reply(0, mcpContinue, 409)
  assert.equal(requests.some(item => item.method === 'SignInMcpServer'), false)
  const result = await reply(0, mcpLogin)
  assert.equal(result.authorizationUrl, mcp.url)
  assert.deepEqual(requests.find(item => item.method === 'SignInMcpServer').params, { sessionId: id, serverName: 'docs' })
  replace([...interactions, { interactionId: 'other', interactionQuery: { futureQuery: {} } }])
  const snapshot = await next(state => state.permissions.length === 2)
  assert.equal(JSON.stringify(snapshot).includes(mcp.url), false)
  assert.equal((await reply(0, mcpLogin)).authorizationUrl, mcp.url)
  assert.equal(requests.filter(item => item.method === 'SignInMcpServer').length, 1)
  await reply(0, mcpContinue, 409)
  assert.deepEqual(responses(), [])
  mcp.servers = [{ name: 'docs', serverIdentifier: 'docs-id', ready: {} }]
  const closed = once(watches.get('SignInMcpServer'), 'close')
  push('SignInMcpServer', { signedIn: {} })
  await closed
  await reply(0, mcpContinue)
  assert.deepEqual(responses(), [{ sessionId: id, interactionId: 'request-0',
    interactionResponse: { id: 7, mcpAuthRequestResponse: { approved: {} } } }])
})

test('Grok MCP 服务身份不匹配、失败或原生撤回不能授权，撤回结束登录流', { timeout: 6500 }, async t => {
  const mcp = mcpFixture()
  const { reply, responses, requests, push, watches, replace, next } = await approvals(t, [mcpAuth], { mcp })
  mcp.servers[0].serverIdentifier = 'another'
  await reply(0, mcpLogin, 409)
  assert.equal(requests.some(item => item.method === 'SignInMcpServer'), false)
  mcp.servers = mcpFixture().servers
  await reply(0, mcpLogin)
  const closed = once(watches.get('SignInMcpServer'), 'close')
  push('SignInMcpServer', { failed: { message: 'private-error' } })
  await closed
  const failed = await reply(0, mcpContinue, 409)
  assert.equal(JSON.stringify(failed).includes('private-error'), false)
  await reply(0, mcpLogin)
  const withdrawn = once(watches.get('SignInMcpServer'), 'close')
  replace([])
  await next(state => !state.permissions.length)
  await withdrawn
  await reply(0, mcpContinue, 409)
  assert.deepEqual(responses(), [])
})

test('Grok MCP 授权取消向原查询回拒绝，不提交凭据或触发登录', { timeout: 5000 }, async t => {
  const { reply, responses, requests } = await approvals(t, [mcpAuth])
  await reply(0, { answer: { action: 'cancel' } })
  assert.equal(requests.some(item => item.method === 'SignInMcpServer'), false)
  assert.deepEqual(responses()[0].interactionResponse, { id: 7, mcpAuthRequestResponse: { rejected: {} } })
})

test('Grok MCP 设置页走同一登录流，按本次登录检查状态，替换服务不能冒领授权', { timeout: 6500 }, async t => {
  const mcp = mcpFixture()
  const { action, watch, push, watches } = await setup(t, { mcp })
  const next = await watch(id)
  await next(state => state.status === 'running')
  const manage = input => action({ action: 'manage', sessionId: id, input: { operation: 'mcp', ...input } })
  const { attemptId, authorizationUrl } = await manage({ action: 'login', name: 'docs' })
  assert.equal(authorizationUrl, mcp.url)
  assert.ok(attemptId)
  const status = () => manage({ action: 'login-status', attemptId })
  assert.equal((await status()).state, 'pending')
  const closed = once(watches.get('SignInMcpServer'), 'close')
  mcp.servers = [{ name: 'docs', serverIdentifier: 'another', ready: {} }]
  push('SignInMcpServer', { signedIn: {} })
  await closed
  assert.equal((await status()).state, 'failed')
  assert.equal((await manage({ action: 'login-status', attemptId: 'other' })).state, 'unknown')
})

test('会话专属的 MCP 服务即使没有全局启停配置也能登录，非授权地址不能发给网页', { timeout: 5000 }, async t => {
  const mcp = { ...mcpFixture(), url: 'javascript:alert(1)' }
  const { action, watch } = await setup(t, { mcp })
  const next = await watch(id)
  await next(state => state.status === 'running')
  const manage = (actionName, status) => action({ action: 'manage', sessionId: id,
    input: { operation: 'mcp', action: actionName, name: 'docs' } }, status)
  const { servers: [row] } = await manage('list')
  assert.equal(row.enabled, undefined)
  assert.equal(row.canLogin, true)
  await manage('login', 409)
})

test('Grok MCP 设置只为当前登录确认的服务显示 OAuth 授权状态', { timeout: 5000 }, async t => {
  const mcp = mcpFixture()
  const { action, watch, watches, push } = await setup(t, { mcp })
  const next = await watch(id)
  await next(state => state.status === 'running')
  const manage = name => action({ action: 'manage', sessionId: id, input: { operation: 'mcp', action: name, name: 'docs' } })
  await manage('login')
  const closed = once(watches.get('SignInMcpServer'), 'close')
  mcp.servers = [{ name: 'docs', serverIdentifier: 'docs-id', ready: {} }]
  push('SignInMcpServer', { signedIn: {} })
  await closed
  assert.equal((await manage('list')).servers[0].authStatus, 'oAuth')
  mcp.servers[0].serverIdentifier = 'other-id'
  assert.equal((await manage('list')).servers[0].authStatus, 'unknown')
})
