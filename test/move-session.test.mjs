import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { projectCatalog } from '../src/client/native-dsh/catalog.js'
import { codexWorkspaceMember } from '../src/client/workspaces.js'
import { createProjectActionRoute, createProjectOpener } from '../src/host/project-actions.mjs'
import { createThreadSubmissionQueue } from '../src/host/thread-runtime.mjs'
import { pinnedSectionId } from '../src/shared/thread-sections.js'
import { nativeRpc } from './support/codex-rpc.mjs'

async function fixture(t) {
  const state = { queue: [], terminals: [], archived: false }
  const { socketPath, signal, calls } = await nativeRpc(t, (method, params) => {
    const { thread, projects } = state
    if (method.startsWith('thread/') && method !== 'thread/list') assert.equal(params.threadId, thread.id)
    switch (method) {
      case 'thread/read': return { thread }
      case 'thread/list':
        assert.equal(params.archived, true)
        assert.deepEqual(params.includedThreadIds, [thread.id])
        return { data: state.archived ? [thread] : [] }
      case 'thread/resume':
        thread.status = { type: 'idle' }
        state.onResume?.()
        return { thread }
      case 'thread/queue/list': return { data: state.queue }
      case 'thread/backgroundTerminals/list': return { data: state.terminals }
      case 'thread/settings/update':
        thread.cwd = params.cwd
        return {}
      case 'thread/metadata/update':
        if (state.failure) throw new Error(state.failure)
        thread.projectId = params.projectId || null
        if (state.lostReceipt) throw new Error('receipt lost')
        return { thread }
      case 'project/read': return { project: projects.find(project => project.id === params.projectId) }
      case 'project/list': return { data: projects }
      case 'project/create': {
        const project = { id: 'created', roots: params.roots, name: params.name }
        projects.push(project)
        return { project }
      }
      default: throw new Error(method)
    }
  })
  const [a, b, c] = ['a', 'b', 'c'].map(name => join(dirname(socketPath), name))
  await Promise.all([a, b, c].map(path => mkdir(path)))
  state.projects = [{ id: 'a', roots: [{ path: a }, { path: c }] }, { id: 'b', roots: [{ path: b }] }]
  state.thread = { id: 'one', cwd: b, projectId: 'b', name: 'Task', status: { type: 'notLoaded' },
    section: { id: pinnedSectionId }, historyMode: 'paginated' }
  const route = createProjectActionRoute(socketPath, signal, createThreadSubmissionQueue(), createProjectOpener())
  const move = async overrides => {
    const response = await route.fetch(new Request('http://local' + route.path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'move-thread', threadId: 'one', expectedProjectId: 'b', expectedCwd: b,
        projectId: 'a', cwd: a, switchCwd: true, ...overrides }),
    }))
    return { status: response.status, ...await response.json() }
  }
  const writes = () => calls.filter(call => call.method.endsWith('/update') || call.method === 'project/create')
  return { state, move, writes, calls, a, b, c }
}

test('跨项目切换冷会话目录，原 ID 和置顶保留，另一条会话仍留在原项目', async t => {
  const { state, move, writes, a } = await fixture(t)
  const sibling = { ...state.thread, id: 'two', section: null }
  const result = await move()
  assert.equal(result.status, 200, result.error)
  assert.deepEqual(writes(), [
    { method: 'thread/settings/update', params: { threadId: 'one', cwd: a } },
    { method: 'thread/metadata/update', params: { threadId: 'one', projectId: 'a' } },
  ])
  const { sessions, workspaces } = projectCatalog({ projects: state.projects, threads: [result.thread, sibling] })
  assert.deepEqual(workspaces.items.map(row => row.sessionIds), [['one'], ['two']])
  assert.deepEqual(workspaces.pinnedSessionIds, ['one'])
  assert.equal(sessions.byId.one.cwd, a)
})

test('归档会话只改归属，不恢复、不切换目录；仅保留目录时复用项目或只登记目标', async t => {
  const { state, move, calls, b, c, writes } = await fixture(t)
  state.archived = true
  assert.match((await move()).error, /只能移动归属/)
  assert.deepEqual(writes(), [])
  const first = await move({ switchCwd: false, projectId: null })
  assert.equal(first.thread.projectId, 'a')
  assert.equal(first.thread.cwd, b)
  assert.equal(first.project.id, 'a')
  state.projects[0].roots.pop()
  const next = await move({ expectedProjectId: 'a', cwd: c, projectId: null, switchCwd: false })
  assert.equal(next.thread.projectId, 'created')
  assert.equal(next.project.roots[0].path, c)
  assert.equal(next.thread.cwd, b)
  assert.deepEqual(writes().map(call => call.method), ['thread/metadata/update', 'project/create', 'thread/metadata/update'])
  assert.equal(calls.some(call => ['thread/resume', 'thread/unarchive'].includes(call.method)), false)
})

test('移至自动目录会清除原归属，无须登记项目或转换同目录会话', async t => {
  const { move, c, writes } = await fixture(t)
  const { thread } = await move({ projectId: null, cwd: c })
  assert.equal(thread.cwd, c)
  assert.equal(thread.projectId, null)
  assert.equal(writes().length, 2)
  assert.equal(writes()[1].params.projectId, '')
})

test('待发、运行、后台进程和恢复期间的归属变更都在首笔写入前阻止切换', async t => {
  const { state, move, writes, calls } = await fixture(t)
  state.queue = [{}]
  assert.equal((await move()).reason, 'worktree-queue')
  assert.equal(calls.some(call => call.method === 'thread/resume'), false)
  state.queue = []
  state.thread.status.type = 'active'
  assert.equal((await move()).reason, 'worktree-active')
  state.thread.status.type = 'idle'
  state.terminals = [{}]
  assert.equal((await move()).reason, 'worktree-background')
  state.terminals = []
  state.thread.status.type = 'notLoaded'
  state.onResume = () => { state.thread.projectId = 'third' }
  assert.equal((await move()).reason, 'project-changed')
  assert.deepEqual(writes(), [])
})

test('拒绝过期来源、错误项目根、缺失目标和无法独立归组的会话', async t => {
  const { state, move, writes, a, c } = await fixture(t)
  for (const action of [{ expectedCwd: a }, { expectedProjectId: null }, { projectId: 'removed' }, { cwd: c },
    { projectId: null, cwd: join(c, 'missing') }, { projectId: undefined }, { switchCwd: undefined }]) {
    assert.equal((await move(action)).status, 400)
  }
  const original = state.thread
  for (const changes of [{ parentThreadId: 'parent' }, { ephemeral: true }, { status: { type: 'idle' }, name: '' }]) {
    state.thread = { ...original, ...changes }
    assert.equal((await move()).status, 400)
  }
  assert.deepEqual(writes(), [])
})

test('目录已切换而归属写入失败时按回读结果重试，不重复切换', async t => {
  const { state, move, writes, a } = await fixture(t)
  state.failure = 'project unavailable'
  const failed = await move()
  assert.equal(failed.status, 409)
  assert.match(failed.error, /工作目录已切换.*project unavailable/)
  const { thread } = failed.moveRecovery
  assert.equal(thread.projectId, 'b')
  assert.equal(thread.cwd, a)
  state.failure = null
  const result = await move({ expectedCwd: thread.cwd, expectedProjectId: thread.projectId })
  assert.equal(result.thread.projectId, 'a')
  assert.equal(writes().filter(call => call.method === 'thread/settings/update').length, 1)
})

test('仅改归属时登记成功也能回读，重试复用项目', async t => {
  const { state, move, writes, b, c } = await fixture(t)
  state.projects[0].roots.pop()
  state.failure = 'write failed'
  const action = { switchCwd: false, cwd: c, projectId: null }
  const failed = await move(action)
  assert.equal(failed.status, 409)
  assert.equal(failed.moveRecovery.project.id, 'created')
  assert.equal(failed.moveRecovery.thread.cwd, b)
  assert.equal(failed.moveRecovery.thread.projectId, 'b')
  state.failure = null
  assert.equal((await move(action)).thread.projectId, 'created')
  assert.equal(writes().filter(call => call.method === 'project/create').length, 1)
})

test('归属已写入但未收到确认，核对原生状态后返回成功，同一来源的过期操作不能覆盖它', async t => {
  const { state, move, writes, a, c } = await fixture(t)
  state.lostReceipt = true
  const [first, stale] = await Promise.all([move(), move({ projectId: null, cwd: c })])
  assert.equal(first.status, 200)
  assert.equal(first.thread.projectId, 'a')
  assert.equal(first.thread.cwd, a)
  assert.match(stale.error, /已变化/)
  assert.equal(writes().length, 2)
})

test('聚合行优先绑定 Codex 项目，其他来源的同名原生身份只能提供目录', () => {
  const members = [{ sourceId: 'dsh', nativeId: 'project:dsh', path: '/visible' }]
  assert.equal(codexWorkspaceMember(members), undefined)
  members.push({ sourceId: 'codex', nativeId: 'directory:/dir', path: '/dir' })
  assert.equal(codexWorkspaceMember(members), members[1])
  members.push({ sourceId: 'codex', nativeId: 'project:native', path: '/root' })
  assert.equal(codexWorkspaceMember(members), members[2])
})
