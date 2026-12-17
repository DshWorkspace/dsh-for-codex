import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceCacheKey, openWorkspaceCache } from '../src/client/native-dsh/workspace-cache.js'
import { sessionActivity } from '../src/client/native-dsh/aggregate-workspace-groups.js'
import { filterWorkspaceRows } from '../src/client/native-dsh/aggregate-workspace-filter.js'

const row = (workspaceId, title = workspaceId) => ({
  workspaceId, path: '/' + workspaceId, title, createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [workspaceId],
})
const mode = { mode: 'aggregate', workspaceCache: 'host-A' }
const sources = ['codex', 'dsh', 'agy']
const snapshots = ['codex', 'both', 'dsh', 'agy'].map(id => row(id))
function describe(item) {
  return item.workspaceId === 'both' ? { codex: { active: true, time: 4500 }, dsh: { active: true, time: 1000 } }
    : { [item.workspaceId]: { active: true, time: 2000 } }
}

function fixture(t) {
  const previous = globalThis.window
  const data = new Map()
  globalThis.window = { localStorage: { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) } }
  t.after(() => { globalThis.window = previous })
  const open = (scope = mode, agents = sources) => openWorkspaceCache(workspaceCacheKey(scope, 'workspaces'), agents)
  return { open, data }
}

test('侧栏刷新先用目录标题和活动时间，不持久化会话及正文，真实数据接管后使用当前顺序', t => {
  const { open, data } = fixture(t)
  const saved = open()
  saved.update(snapshots.map(item => ({ ...item, sessionIds: ['session-secret'], body: 'message-secret' })), new Set(sources), describe)
  saved.save()
  const records = JSON.parse([...data.values()][0])
  assert(records.every(item => !item.sessionIds && !item.body))
  const reopened = open()
  const initial = reopened.update([], new Set(), describe)
  assert.deepEqual(initial.map(item => item.title), ['codex', 'both', 'dsh', 'agy'])
  assert(initial.every(item => !item.sessionIds.length))
  assert.equal(initial[1].lastSessionActivityAt, 4500)
  const partial = reopened.update([row('both'), row('dsh', 'renamed')], new Set(['dsh']), () => ({ dsh: { active: true, time: 1000 } }))
  assert.equal(partial.length, 4)
  assert.equal(partial.find(item => item.workspaceId === 'both').lastSessionActivityAt, 4500)
  assert.equal(partial.find(item => item.workspaceId === 'dsh').title, 'renamed')
  const confirmed = [row('both'), row('codex')]
  assert.equal(reopened.update(confirmed, new Set(sources), describe), confirmed)
  reopened.save()
  assert.deepEqual(open().update([], new Set(), describe).map(item => item.title), ['both', 'codex'])
})

test('单个来源不可用时只保留它的目录，停用、换 Host 或切换入口不复用这些目录', t => {
  const { open, data } = fixture(t)
  const saved = open()
  saved.update(snapshots, new Set(sources), describe)
  saved.save()
  const partial = open()
  assert.deepEqual(partial.update([], new Set(['codex', 'dsh']), describe).map(item => item.title), ['agy'])
  partial.save()
  assert.equal(open(mode, ['codex', 'dsh']).update([], new Set(), describe).length, 0)
  assert.equal(open({ ...mode, workspaceCache: 'host-B' }).hasRows, false)
  assert.equal(open({ ...mode, mode: 'codex' }).hasRows, false)
  assert.equal(open({ mode: 'aggregate' }).hasRows, false)
  data.set([...data.keys()][0], 'invalid')
  assert.equal(open().hasRows, false)
})

test('路径别名完成核对时合并未就绪来源的活动，侧会话不能推进工作区时间', t => {
  const { open } = fixture(t)
  const saved = open()
  saved.update([row('alias'), row('real')], new Set(sources), item =>
    item.workspaceId === 'alias' ? { codex: { time: 6000 } } : { dsh: { time: 1200 }, agy: { time: 4000 } })
  saved.save()
  const grouped = open().update([{ ...row('real'), workspaceAliases: ['alias'] }], new Set(['dsh']), () => ({ dsh: { time: 3000 } }))
  assert.deepEqual(grouped.map(item => [item.workspaceId, item.lastSessionActivityAt]), [['real', 6000]])
  for (const origin of ['side', 'subagent']) assert.equal(sessionActivity({ origin, updatedAt: 9000 }, false), 0)
  assert.equal(sessionActivity({ origin: 'rewind', updatedAt: 9000 }, false), 9000)
})

test('来源未返回时按已选 Agent 预览空目录和草稿，仅使用命中来源的时间', t => {
  const { open } = fixture(t)
  const cache = open()
  const extra = {
    empty: { dsh: { time: 0 } },
    draft: { dsh: { time: 3000 }, codex: { time: 5000 } },
    mixed: { dsh: { time: 0 }, codex: { active: true, time: 6000 } },
    archived: { dsh: { archived: true, time: 0 } },
  }
  cache.update([...snapshots, ...Object.keys(extra).map(id => row(id))], new Set(sources),
    item => extra[item.workspaceId] ?? describe(item))
  cache.save()
  const preview = open().update([], new Set(), describe)
  const filter = archivedFilter => filterWorkspaceRows(preview, { byId: {} }, () => false,
    { archivedSessionIds: [], archivedFilter }, ['dsh'], () => [])
  assert.deepEqual(filter('default').map(item => [item.title, item.lastSessionActivityAt]),
    [['both', 1000], ['dsh', 2000], ['empty', undefined], ['draft', 3000]])
  assert.deepEqual(filter('only'), [])
})

test('分批加载时预览保留同一目录的登记和草稿来源，未归档会话到达后按会话筛选', t => {
  const { open } = fixture(t)
  const saved = open()
  saved.update([row('project')], new Set(sources), () => ({
    codex: { registered: true, archived: true, time: 0 },
    agy: { draft: true, archived: true, time: 4000 },
  }))
  saved.save()
  const pending = open()
  const visible = (dsh, source) => {
    const items = pending.update([row('project')], new Set(['dsh']), () => ({ dsh }))
    const list = { byId: { project: { blank: !dsh.active, retainedBy: {} } } }
    return filterWorkspaceRows(items, list, () => false,
      { archivedSessionIds: [], archivedFilter: 'default' }, [source], () => [])
  }
  assert.deepEqual(visible({ draft: true, time: 8000 }, 'codex').map(item => item.title), ['project'])
  assert.deepEqual(visible({ draft: true, time: 8000 }, 'agy').map(item => item.lastSessionActivityAt), [4000])
  assert.deepEqual(visible({ active: true, time: 9000 }, 'codex'), [])
})
