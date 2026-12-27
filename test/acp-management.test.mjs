import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'
import test from 'node:test'
import { acpManagement, manageAcpSession } from '../src/host/acp/management.mjs'

function fixture(capabilities, responses = {}, updates = []) {
  const calls = []
  const log = updates.map(update => ({ kind: 'update', update }))
  const send = async (method, params) => {
    calls.push([method, params])
    if (!Object.hasOwn(responses, method)) throw new Error('unexpected method ' + method)
    const handler = responses[method]
    return typeof handler === 'function' ? handler(params) : handler
  }
  const record = {
    capabilities, info: { sessionId: 'owner', cwd: '/workspace' }, snapshot: { log },
    transport: { ready: Promise.resolve(capabilities), agent: { request: send, notify: send } },
  }
  return { record, calls, log, manage: (input, signal) => manageAcpSession(record, input, signal) }
}

// 运行真实的设置注册、来源切换和技能候选逻辑，省略需要浏览器的图标与样式。
async function loadControls() {
  const primitives = `export const Button = null, Menu = null, Modal = null, Input = null, Tag = null, DisclosureRow = null,
    PathLabel = null, IconApiOutlineMedium = null, IconPluginPinwheelOutlineRegular = null, IconRefreshOutlineRegular = null,
    IconChevronLeftOutlineMedium = null, IconChevronRightOutlineRegular = null, IconSearchOutlineRegular = null,
    IconCodeOutlineRegular = null, IconBranchOutlineRegular = null, IconFolderCloseRegular = null,
    IconCheckOutlineRegular = null, IconChevronDownOutlineRegular = null, IconWarningOutlineRegular = null, Toast = null,
    IconDislikeFillRegular = null, IconDislikeOutlineRegular = null, IconLikeFillRegular = null,
    IconLikeOutlineRegular = null, Tooltip = null`
  const hooks = `export const createElement = (type, props) => ({ type, props }), useLayoutEffect = () => {}, useEffect = run => run(), useCallback = fn => fn, useMemo = fn => fn(),
    useState = initial => [initial, () => {}], useRef = value => ({ current: value }), useSyncExternalStore = (_, read) => read()`
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-store') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        'export const createSnapshotStore = value => ({ getSnapshot: () => value, set: next => { value = next } })') }
      if (specifier === 'react/jsx-runtime') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        'export const Fragment = Symbol(), jsx = (type, props) => ({ type, props }), jsxs = jsx') }
      if (specifier === 'react') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(hooks) }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives' || specifier === '@deepseek-ai/dsh-client-ui-primitives/client') return {
        shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(primitives),
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
      const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
      if (!loader) return next(url, context)
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try {
    const { installAcpManagement } = await import('../src/client/native-acp/management.jsx')
    const { installManagedTasks } = await import('../src/client/native-acp/managed-tasks.jsx')
    const { installBackgroundTerminals } = await import('../src/client/native-dsh/background-terminals.jsx')
    const { SessionPanelActivityHub } = await import('@deepseek-ai/dsh-client-ui-session-panel/src/client/activities.ts')
    return { installAcpManagement, installManagedTasks, installBackgroundTerminals, SessionPanelActivityHub }
  } finally { hook.deregister() }
}

test('原生会话面板按来源观察后台任务，停止操作使用原生线程 ID，关闭后释放订阅', async t => {
  const { installManagedTasks, installBackgroundTerminals, SessionPanelActivityHub } = await loadControls()
  const hub = new SessionPanelActivityHub()
  const listeners = new Set()
  const terminals = new Map([['same', [{ processId: '17', command: 'npm test', cwd: '/project' }]]])
  let snapshot = { acpManagement: { tasks: [{ id: '17', kind: 'task', command: 'npm run build' }] } }
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  const ctx = {
    sessionPanelActivities: hub,
    sessions: { binding: () => ({ session: { getSnapshot: () => snapshot, subscribe } }) },
    inject: (keys, apply) => { if (keys.every(key => key in ctx)) apply(ctx) },
    effect: mount => { const stop = mount(); if (stop) t.after(stop) },
    locale: { register: () => {}, bind: () => key => key },
    slots: { inject: () => {} },
  }
  const previous = globalThis.document
  globalThis.document = { baseURI: 'http://dsh.test/' }
  t.after(() => { globalThis.document = previous })
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    sent.push(JSON.parse(init.body))
    return Response.json({})
  })
  installBackgroundTerminals(ctx, { getSnapshot: () => terminals, subscribe },
    id => id.startsWith('codex:') ? id.slice(6) : undefined)
  installManagedTasks(ctx, id => id.startsWith('agent:'))
  const release = [hub.hold('same'), hub.hold('codex:same'), hub.hold('agent:same')]
  const tasks = id => [...hub.items.getSnapshot().get(id).values()].flat()
  assert.deepEqual(tasks('same'), [])
  assert.deepEqual(tasks('agent:same').map(item => item.text), ['npm run build'])
  const [item] = tasks('codex:same')
  assert.equal(item.text, 'npm test')
  await item.onStop()
  assert.deepEqual(sent, [{ action: 'terminate-background-terminal', threadId: 'same', processId: '17' }])
  snapshot = { acpManagement: { tasks: [] } }
  for (const notify of listeners) notify()
  assert.deepEqual(tasks('agent:same'), [])
  for (const stop of release) stop()
  assert.equal(listeners.size, 0)
})

test('Grok 技能和设置绑定所选来源，只读历史仍能浏览插件且不自动连接 MCP', async t => {
  const { installAcpManagement, SessionPanelActivityHub } = await loadControls()
  const previous = globalThis.__DSH_CODEX_WEB_MODE__
  globalThis.__DSH_CODEX_WEB_MODE__ = { mode: 'aggregate' }
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = previous })
  const { calls, manage } = fixture({ grok: true }, { '_x.ai/feedback': { success: true, outcome: 'local_only' }, '_x.ai/skills/list': { result: { skills: [
    { name: 'foo', enabled: false }, { name: 'hidden', user_invocable: false },
    { name: 'demo', enabled: true, user_invocable: true, display_name: 'Review' },
  ] } } })
  let source, select, update
  let sessionId = 'other:owner'
  const slots = new Map()
  const state = { acpManagement: { grok: true, attached: true }, openState: 'open' }
  const session = { manage, sessionId: 'g:owner', getSnapshot: () => state,
    subscribe: notify => { update = notify; return () => {} } }
  const ctx = {
    sessionPanelActivities: new SessionPanelActivityHub(),
    feedbackUi: { openSession: () => {} }, on: () => () => {},
    inject: (_, setup) => setup(ctx), effect: effect => { const stop = effect(); if (stop) t.after(stop) },
    locale: { register: () => {}, bind: () => key => key },
    slots: { entries: () => [], inject: (_, install) => install(), register: ({ name, id, inject }, render) => {
      if (inject) render.inject = inject
      slots.set(name + id, render)
      return () => slots.delete(name + id)
    } },
    inputTriggers: { registerSource: value => { source = value; return () => {} } },
    sessions: { list: { subscribe: () => () => {} }, binding: () => ({ session }) },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId }), subscribe: notify => { select = notify; return () => {} } } },
  }
  installAcpManagement(ctx, id => id === 'g:owner')
  const mcp = 'settings.sectionacp-mcp'
  assert.equal(slots.has(mcp), false)
  sessionId = 'g:owner'
  select()
  const plugins = 'settings.sectionacp-plugins'
  assert.equal(slots.get(mcp)({}).props.threadId, sessionId)
  assert.equal(slots.get(plugins)({}).props.readOnly, false)
  assert.deepEqual(await source.candidates({ sessionId: 'other:owner' }, { query: '' }), [])
  const candidates = await source.candidates({ sessionId: 'g:owner' }, { query: 'view' })
  assert.deepEqual(candidates.map(row => row.name), ['demo'])
  assert.deepEqual(source.onPick({ candidate: candidates[0], session }), { text: '/demo ' })
  assert.deepEqual(calls, [['_x.ai/skills/list', { sessionId: 'owner', cwd: '/workspace' }]])
  state.acpManagement.attached = false
  update()
  const deferred = slots.get(mcp)({ t: key => key })
  deferred.type(deferred.props)
  assert.equal(deferred.props.defer, true)
  assert.equal(slots.get(plugins)({}).props.readOnly, true)
  state.commands = [{ skill: true, name: 'agent-skill' }, { name: 'compact' }]
  assert.deepEqual(await source.candidates({ sessionId }, { query: '' }), [state.commands[0]])
  // 同一菜单按当前会话选用标记，OpenCode 的句中引用不能变成斜杠路径。
  state.acpCapabilities = { opencode: true }
  assert.deepEqual(source.onPick({ candidate: state.commands[0], session, position: 'inline' }), { text: '$agent-skill ' })
  delete state.acpCapabilities
  assert.equal(calls.length, 1)
  // Grok 不注册回复评分，原生命令仍能打开会话反馈草稿。取消第二次确认时不能发出任何请求。
  assert.equal(slots.has('conversation.chat.assistant-actionsacp-feedback'), false)
  const overlay = slots.get('conversation.input.overlayacp-feedback-dialog')
  const injected = overlay.inject(sessionId)
  ctx.feedbackUi.openSession(sessionId)
  assert.equal(injected.grokDialog.state.getSnapshot().target.kind, 'session')
  const savedWindow = globalThis.window
  t.after(() => { globalThis.window = savedWindow })
  globalThis.window = { confirm: () => false }
  const editor = overlay({ ...injected, useSession: select => select(state), t: key => key }).props
  editor.edit({ text: 'draft' })
  await editor.submit()
  assert.equal(injected.grokDialog.state.getSnapshot().text, 'draft')
  assert.equal(calls.length, 1)
  globalThis.window.confirm = () => true
  await editor.submit()
  assert.equal(injected.grokDialog.state.getSnapshot().target, null)
  assert.equal(editor.t('toast.recorded'), 'local')
  assert.deepEqual(calls.at(-1), ['_x.ai/feedback', { session_id: 'owner', client_type: 'desktop', feedback_text: 'draft' }])
  sessionId = 'other:owner'
  select()
  assert.equal(slots.has(mcp), false)
  assert.equal(slots.has(plugins), false)
})

test('MCP 列表隔离配置和环境变量，操作遵循原生字段与托管策略', async () => {
  const { calls, manage } = fixture({ grok: true }, {
    '_x.ai/mcp/list': { servers: [
      { name: 'git', env: [{ name: 'TOKEN', value: 'private' }], setupValues: { key: 'private' },
        session: { enabled: true, status: 'ready', tools: [{ name: 'look', description: 'Find', enabled: true, _meta: { token: 'private' } }] } },
      { name: 'blocked', session: { enabled: false, blockedReason: 'managed' } },
    ] },
    '_x.ai/mcp/auth_status': { servers: [{ server_name: 'git', status: 'needs_auth' }] },
    '_x.ai/mcp/auth_trigger': { status: 'authenticated' },
    '_x.ai/mcp/toggle_tool': { result: { ok: true } },
  })
  const request = { operation: 'mcp', name: 'git', session_id: 'other' }
  const { servers } = await manage({ ...request, action: 'list' })
  assert.deepEqual(servers[0], {
    name: 'git', enabled: true, runtimeStatus: 'authenticationRequired', authStatus: 'notLoggedIn',
    tools: [{ name: 'look', description: 'Find', enabled: true }],
  })
  assert.equal(servers[1].enabled, undefined)
  await assert.rejects(manage({ ...request, action: 'toggle', name: 'blocked', enabled: true }), { status: 409 })
  await assert.rejects(manage({ ...request, action: 'toggle', tool: 'unknown', enabled: false }), { status: 409 })
  assert.deepEqual(await manage({ ...request, action: 'login' }), { state: 'success' })
  assert.deepEqual(calls.at(-1), ['_x.ai/mcp/auth_trigger', { session_id: 'owner', server_name: 'git' }])
  await manage({ ...request, action: 'toggle', tool: 'look', enabled: false })
  assert.deepEqual(calls.at(-1), ['_x.ai/mcp/toggle_tool', { session_id: 'owner', server_name: 'git', tool_name: 'look', enabled: false }])
})

test('安装仅可选择仍然在原生目录的插件，浏览器不能指定安装来源，也不能把失败回执当作成功', async () => {
  const sources = [{ sourceName: 'catalog', sourceUrlOrPath: 'private', plugins: [{ name: 'demo', relativePath: 'one' }] }]
  const { calls, manage, record } = fixture({ grok: true }, {
    '_x.ai/marketplace/list': { sources }, '_x.ai/marketplace/action': { status: 'success' },
    '_x.ai/plugins/list': { plugins: [{ name: 'demo', id: 'user/id/demo' }] },
    '_x.ai/plugins/action': { result: { status: 'validation_error', message: 'private' } },
  })
  const operation = 'plugins'
  record.snapshot.acpManagement = { grok: true, attached: false }
  const listing = await manage({ operation, action: 'catalog' })
  assert.doesNotMatch(JSON.stringify(listing), /private/)
  const id = listing.catalog.marketplaces[0].plugins[0].id
  await assert.rejects(manage({ operation, action: 'install', id }), { status: 409 })
  assert.equal(calls.length, 1)
  record.snapshot.acpManagement.attached = true
  await manage({ operation, action: 'install', id, source_url_or_path: 'other' })
  assert.deepEqual(calls.at(-1), ['_x.ai/marketplace/action', { sessionId: 'owner',
    action: { type: 'install', source_url_or_path: 'private', plugin_relative_path: 'one' } }])
  sources.length = 0
  await assert.rejects(manage({ operation, action: 'install', id }), { status: 409 })
  assert.equal(calls.filter(([method]) => method === '_x.ai/marketplace/action').length, 1)
  const { installed } = await manage({ operation, action: 'installed' })
  await assert.rejects(manage({ operation, action: 'disable', id: installed.marketplaces[0].plugins[0].id }),
    error => error.status === 409 && !error.message.includes('private'))
  assert.equal(calls.at(-1)[1].action.plugin_id, 'user/id/demo')
})

test('后台任务、终端和子 Agent 只操作当前会话条目，子消息只能使用实时地址', async () => {
  const child = { subagentId: 'child', parentSessionId: 'owner', description: 'inspect' }
  const { calls, manage, log } = fixture({ grok: true }, {
    '_x.ai/task/list': { tasks: [{ task_id: 'a', command: 'test', output: 'private' },
      { task_id: 'b', owner_session_id: 'other' }, { task_id: 'c', completed: true }] },
    '_x.ai/terminal/list': { terminals: [{ terminalId: 't', sessionId: 'owner' }, { terminalId: 'z', sessionId: 'other' }] },
    '_x.ai/subagent/list_running': { subagents: [child, { subagentId: 'foreign', parentSessionId: 'other' }] },
    '_x.ai/subagent/message': { result: { kind: 'accepted', messageId: 'sent' } },
    '_x.ai/subagent/get': { snapshot: { ...child, status: 'running', turnCount: 5 } },
    '_x.ai/subagent/cancel': { cancelled: true }, '_x.ai/task/kill': { outcome: 'Killed' },
    '_x.ai/terminal/output': { output: 'status', truncated: false }, '_x.ai/terminal/kill': { outcome: 'killed' },
  }, [{ sessionUpdate: 'subagent_spawned', subagent_id: 'child', parent_session_id: 'owner', agentAddress: 'private' }])
  const result = await manage({ operation: 'tasks' })
  assert.deepEqual(result.tasks.map(item => item.id), ['a', 't', 'child'])
  assert.doesNotMatch(JSON.stringify(result), /private/)
  for (const [kind, id] of [['task', 'b'], ['terminal', 'z'], ['child', 'foreign']]) {
    await assert.rejects(manage({ operation: 'stop', kind, id }), { status: 409 })
  }
  assert.equal(calls.some(([method]) => method.endsWith('/kill') || method.endsWith('/cancel')), false)
  const send = { kind: 'child', id: 'child', operation: 'message', text: 'keep going', agentAddress: 'foreign', queue: true }
  await manage(send)
  assert.deepEqual(calls.at(-1)[1], { sessionId: 'owner', agentAddress: 'private', queue: true,
    content: [{ type: 'text', text: 'keep going' }] })
  log[0].replay = true
  await assert.rejects(manage(send), { status: 409 })
  assert.equal((await manage({ operation: 'inspect', kind: 'child', id: 'child' })).turnCount, 5)
  assert.equal((await manage({ operation: 'inspect', kind: 'terminal', id: 't' })).output, 'status')
  for (const { kind, id } of result.tasks) assert.equal((await manage({ operation: 'stop', kind, id })).accepted, true)
})

test('Claude 已完成的异步任务不能再停止，历史回放和未连接的会话不提供实时任务', async () => {
  const caps = { air: ['asyncTasks'] }
  const { calls, log, manage } = fixture(caps, { '_session/async_task/stop': { stopped: false } }, [
    { sessionUpdate: 'async_task_spawned', asyncTaskId: 'one', canStop: true, name: 'job' },
    { sessionUpdate: 'async_task_progress', asyncTaskId: 'one', summary: 'updated' },
  ])
  assert.deepEqual(acpManagement(caps, log, false).tasks, [])
  const [task] = acpManagement(caps, log).tasks
  assert.equal(task.command, 'updated')
  await assert.rejects(manage({ ...task, operation: 'stop' }), { status: 409 })
  log.push({ update: { sessionUpdate: 'async_task_state_update', asyncTaskId: 'one', state: 'completed' } })
  assert.deepEqual(acpManagement(caps, log).tasks, [])
  await assert.rejects(manage({ ...task, operation: 'stop' }), { status: 409 })
  assert.deepEqual(calls, [['_session/async_task/stop', { sessionId: 'owner', asyncTaskId: 'one' }]])
  log.pop()
  log[0].replay = true
  assert.deepEqual(acpManagement(caps, log).tasks, [])
})

test('v2 仅停止状态列表中声明可取消的后台工具或终端', async () => {
  const caps = { v2: true }
  const { calls, log, manage } = fixture(caps, { 'terminal/cancel': {}, 'tool_call/cancel': {} }, [
    { sessionUpdate: 'terminal_update', terminalId: 't', capabilities: { cancel: {} } },
    { sessionUpdate: 'tool_call', toolCallId: 'q', title: 'check' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'q', capabilities: { cancel: {} } },
    { sessionUpdate: 'state_update', state: 'idle', background: [
      { type: 'terminal', terminalId: 't' }, { type: 'tool_call', toolCallId: 'q' },
    ] },
  ])
  for (const task of acpManagement(caps, log).tasks) await manage({ ...task, operation: 'stop' })
  assert.deepEqual(calls, [['terminal/cancel', { sessionId: 'owner', terminalId: 't' }],
    ['tool_call/cancel', { sessionId: 'owner', toolCallId: 'q' }]])
  log.push({ update: { sessionUpdate: 'state_update', background: [] } })
  await assert.rejects(manage({ operation: 'stop', kind: 'terminal', id: 't' }), { status: 409 })
})

test('工作树在所属仓库中重新校验，Grok 用原生检出，其他来源复用 Git 检出', async t => {
  await mkdir('.runtime', { recursive: true })
  const root = await mkdtemp(join(process.cwd(), '.runtime', 'acp-wt-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const cwd = join(root, 'repo')
  const checkout = join(root, 'checkout')
  await mkdir(cwd)
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base')
  const { calls, record, manage } = fixture({ grok: true }, {
    '_x.ai/git/worktree/list': { result: [{ path: checkout, label: 'demo' }] },
    '_x.ai/git/worktree/create_from_worktree_sync': params => {
      git('worktree', 'add', '--detach', checkout, params.gitRef)
      return { worktreePath: checkout, sourceGitRoot: cwd }
    },
  })
  record.info.cwd = cwd
  const operation = 'worktrees'
  const selection = { id: randomUUID(), kind: 'new', baseRef: 'refs/heads/main' }
  assert.deepEqual(await manage({ operation, selection }), { cwd: checkout })
  assert.equal(calls[0][1].sourceWorktreePath, cwd)
  assert.equal((await manage({ operation })).options.worktrees[0].branchLabel, 'demo')
  record.capabilities = {}
  const existing = { id: randomUUID(), kind: 'existing', path: checkout }
  assert.deepEqual(await manage({ operation, selection: existing }), { cwd: checkout })
  await assert.rejects(manage({ operation, selection: { ...existing, path: root } }))
  assert.equal(calls.length, 2)
})

test('Grok 反馈要求明确确认，按原生轮号提交评分，不转发额外数据或 trace 令牌', async () => {
  let outcome = 'local_only'
  const { calls, manage } = fixture({ grok: true }, {
    '_x.ai/feedback': () => ({ success: true, outcome, traceUploadToken: 'private' }),
  }, [
    { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 8 }, content: { type: 'text', text: 'private' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private' } },
  ])
  const draft = { operation: 'feedback', text: 'ok', session_id: 'other', metadata: 'private',
    request_trace_upload_token: true, images: ['private'] }
  await assert.rejects(manage(draft), { status: 400 })
  assert.equal(calls.length, 0)
  draft.confirmed = true
  assert.deepEqual(await manage(draft), { outcome: 'local' })
  assert.deepEqual(calls[0], ['_x.ai/feedback', { session_id: 'owner', client_type: 'desktop', feedback_text: 'ok' }])
  const rating = { ...draft, rating: 'negative', category: 'task-result',
    target: { turn: 0, turnCount: 1, anchor: { targetPromptIndex: 7 } } }
  await assert.rejects(manage(rating), { status: 409 })
  outcome = 'submitted'
  rating.target.anchor.targetPromptIndex = 8
  assert.deepEqual(await manage(rating), { outcome: 'submitted' })
  assert.deepEqual(calls[1][1], { session_id: 'owner', client_type: 'desktop', feedback_text: 'ok',
    rating_type: 'thumbs', rating_value: -1, turn_number: 8, feedback_categories: ['task-result'] })
  outcome = 'outcome_unknown'
  await assert.rejects(manage(draft), { status: 502 })
  assert.equal(calls.length, 3)
})
