import assert from 'node:assert/strict'
import test from 'node:test'
import { aggregateDirectoryWorkspaceId, workspacePreferenceKeys, preserveAbsentSessionOrder, projectAggregateWorkspaceGroups } from '../src/client/native-dsh/aggregate-workspace-groups.js'
import { projectCatalog } from '../src/client/native-dsh/catalog.js'

const old = '2025-01-01T00:00:00.000Z'

test('可见会话拖动或置顶时保留离线会话的旧位置，移出本组的已知会话不复原', () => {
  const prior = ['offline:first', 'dsh:a', 'codex:b', 'offline:last', 'codex:moved']
  const visible = ['codex:b', 'dsh:a', 'codex:new']
  assert.deepEqual(preserveAbsentSessionOrder(prior, visible, new Set([...visible, 'codex:moved'])),
    ['offline:first', 'codex:b', 'dsh:a', 'offline:last', 'codex:new'])
  assert.deepEqual(preserveAbsentSessionOrder(prior, [], new Set()), prior)
})

function source(id) {
  const project = raw => id === 'dsh' ? raw : `${id}:${raw}`
  return { id, sessionId: project, workspaceId: project }
}

function workspace(workspaceId, path, sessionIds = [], fields = {}) {
  return { workspaceId, path, title: path, sessionIds, createdAt: old, updatedAt: old, ...fields }
}

function project(entries, confirmedPaths) {
  const sources = entries.map(([id]) => source(id))
  const workspaces = entries.map(([, items, , archivedSessionIds = []]) => ({ items, archivedSessionIds }))
  const sessions = entries.map(([, , byId = {}, , phase = 'ready']) => ({ byId, phase }))
  return projectAggregateWorkspaceGroups(sources, workspaces, sessions, confirmedPaths)
}

test('只有绝对路径能生成会用于迁移的聚合目录 ID', () => {
  assert.equal(aggregateDirectoryWorkspaceId('/repo'), 'aggregate-directory:"/repo"')
  const windowsPath = 'C:\\repo'
  assert.equal(aggregateDirectoryWorkspaceId(windowsPath), `aggregate-directory:${JSON.stringify(windowsPath)}`)
  assert.equal(aggregateDirectoryWorkspaceId('repo'), undefined)
  assert.equal(aggregateDirectoryWorkspaceId(''), undefined)
})

test('基座未登记的同目录 ACP 会话共享工作区，各来源会话仍有自己的 ID', () => {
  const [group] = project([
    ['dsh', []],
    ['grok', [workspace('/repo', '/repo', ['same', 'same'])]],
    ['claude', [workspace('/repo', '/repo', ['same'])]],
  ])
  assert.equal(group.row.workspaceId, 'aggregate-directory:"/repo"')
  assert.equal(group.row.title, 'repo')
  assert.deepEqual(group.row.sessionIds, ['grok:same', 'claude:same'])
  assert.deepEqual(group.members, [
    { sourceId: 'grok', nativeId: '/repo', displayId: 'grok:/repo', path: '/repo', registered: false },
    { sourceId: 'claude', nativeId: '/repo', displayId: 'claude:/repo', path: '/repo', registered: false },
  ])
  assert.equal(group.primary, group.members[1])
})

test('把已确认的目录别名合并为规范路径，并保留来源的精确路径', () => {
  const [group] = project([
    ['dsh', [workspace('native', '/alias', [], { title: 'DSH 登记名' })]],
    ['codex', [workspace('project:codex', '/repo', ['thread'], { title: 'Codex 登记名' })]],
    ['grok', [workspace('/second-alias', '/second-alias')]],
  ], { '/alias': '/repo', '/second-alias': '/repo' })
  assert.equal(group.row.path, '/repo')
  assert.equal(group.row.title, 'DSH 登记名')
  assert.equal(group.primary.nativeId, 'native')
  assert.deepEqual(group.members.map(member => member.path), ['/alias', '/repo', '/second-alias'])
  assert.deepEqual(group.row.sessionIds, ['codex:thread'])
})

test('名称相同、父子目录和未确认的相对路径保持独立', () => {
  const groups = project([
    ['dsh', []],
    ['grok', [workspace('one', '/one/repo', ['one']), workspace('relative', 'constructor'), workspace('empty', '')]],
    ['codex', [workspace('directory:/two/repo', '/two/repo', ['two']), workspace('directory:/one/repo/child', '/one/repo/child'),
      workspace('relative', 'constructor'), workspace('empty', '')]],
  ])
  assert.equal(groups.length, 7)
  assert.deepEqual(groups.filter(group => group.row.title === 'repo' && group.row.path.startsWith('/')).map(group => group.row.path),
    ['/one/repo', '/two/repo'])
  assert.deepEqual(groups.filter(group => group.row.path === 'constructor').map(group => group.row.workspaceId),
    ['codex:relative', 'grok:relative'])
  assert.deepEqual(groups.filter(group => !group.row.path).map(group => group.row.workspaceId),
    ['codex:empty', 'grok:empty'])
})

test('同来源登记项共享目录时保留原归属，自动目录跨来源单独合并', () => {
  const entries = [
    ['dsh', [workspace('z', '/repo', ['native', 'repeated']), workspace('a', '/repo', ['repeated', 'other'])],
      { repeated: { workspaceId: 'z' } }],
    ['codex', [workspace('project:repo', '/repo', ['project', 'duplicate']), workspace('directory:/repo', '/repo', ['plain', 'duplicate'])]],
    ['grok', [workspace('/repo', '/repo', ['agent'])]],
  ]
  assert.deepEqual(project(entries).map(({ row }) => [row.workspaceId, row.sessionIds]), [
    ['z', ['native', 'repeated']],
    ['a', ['other']],
    ['codex:project:repo', ['codex:project', 'codex:duplicate']],
    ['aggregate-directory:"/repo"', ['codex:plain', 'grok:agent']],
  ])
  entries[1][4] = 'pending'
  assert.deepEqual(project(entries).map(({ row }) => row.sessionIds), [
    ['native', 'repeated'], ['other'], ['codex:project', 'codex:duplicate'], ['codex:plain', 'grok:agent'],
  ])
})

test('Codex 多根项目维持项目归属，工作树与各根目录可以各自分组', () => {
  const groups = project([
    ['dsh', [workspace('native', '/repo')]],
    ['codex', [workspace('project:multi', '/repo', ['worktree-session'], { roots: ['/repo', '/other'] }),
      workspace('directory:/repo-worktree', '/repo-worktree', ['unregistered']),
      workspace('directory:/other', '/other', ['second-root'])],
    { 'worktree-session': { cwd: '/repo-worktree' } }],
    ['grok', [workspace('/repo', '/repo', ['root']), workspace('/repo-worktree', '/repo-worktree', ['worktree'])]],
  ])
  assert.deepEqual(groups.map(({ row }) => [row.workspaceId, row.sessionIds]), [
    ['aggregate-directory:"/repo"', ['grok:root']],
    ['codex:project:multi', ['codex:worktree-session']],
    ['aggregate-directory:"/other"', ['codex:second-root']],
    ['aggregate-directory:"/repo-worktree"', ['codex:unregistered', 'grok:worktree']],
  ])
  assert.deepEqual(groups[1].row.roots, ['/repo', '/other'])
})

test('登记项按来源清单顺序，自动目录按最近可用会话时间跨来源排序', () => {
  const groups = project([
    ['dsh', [workspace('first', '/z-native'), workspace('second', '/a-native')]],
    ['codex', [workspace('project:external', '/first-external'), workspace('project:shared', '/a-native'),
      workspace('directory:/a-tie', '/a-tie', ['first']), workspace('directory:/b-recent', '/b-recent', ['second']),
      workspace('directory:/draft', '/draft', ['draft']), workspace('directory:/a-no-activity', '/a-no-activity', ['saved'])],
    { first: { updatedAt: 400 }, second: { updatedAt: 300 }, draft: { updatedAt: 900, blank: true }, saved: { updatedAt: 800 } }, ['saved']],
    ['grok', [workspace('/z-tie', '/z-tie', ['tied']), workspace('/b-recent', '/b-recent', ['newer']),
      workspace('/b-no-activity', '/b-no-activity', ['invalid'])],
    { tied: { updatedAt: 400 }, newer: { updatedAt: 500 }, invalid: { updatedAt: NaN } }],
  ])
  assert.deepEqual(groups.map(({ row }) => row.path), [
    '/z-native', '/a-native', '/first-external', '/draft', '/b-recent', '/a-tie', '/z-tie', '/a-no-activity', '/b-no-activity',
  ])
  assert.equal(groups[3].row.updatedAt, new Date(900).toISOString())
  assert.equal(groups[4].row.updatedAt, new Date(500).toISOString())
  assert.equal(groups[7].row.updatedAt, new Date(0).toISOString())
})

test('来源晚到时保留目录 ID，非基座登记项用稳定的来源 ID 决定名称', () => {
  const dsh = ['dsh', []]
  const grok = ['grok', [workspace('/repo', '/repo', ['grok'])]]
  const codex = ['codex', [workspace('project:repo', '/repo', ['codex'], { title: '登记名称' })]]
  const initial = project([dsh, grok])[0]
  const loaded = project([dsh, grok, codex])[0]
  const reversed = project([dsh, codex, grok])[0]
  assert.equal(initial.row.workspaceId, loaded.row.workspaceId)
  assert.equal(loaded.row.workspaceId, reversed.row.workspaceId)
  assert.equal(loaded.row.title, '登记名称')
  assert.deepEqual(loaded.primary, reversed.primary)
  const codexBase = project([['codex', []], ['dsh', [workspace('native', '/repo', [], { title: 'DSH 名称' })]], grok])[0]
  assert.equal(codexBase.row.title, 'DSH 名称')
  assert.equal(codexBase.row.workspaceId, initial.row.workspaceId)
})

test('归档清单先到时，不把已有项目归属的会话重新推断为没有创建时间的目录', () => {
  const pending = { busy: true, projects: [], threads: [
    { id: 'saved', cwd: '/repo', projectId: 'p', archived: true },
    { id: 'loose', cwd: '/loose', archived: true },
  ] }
  const initial = projectCatalog(pending)
  const rows = ({ workspaces, sessions }) => projectAggregateWorkspaceGroups([source('codex')], [workspaces], [sessions])
    .map(group => group.row)
  assert.deepEqual(rows(initial).map(row => row.path), ['/loose'])
  const ready = { ...pending, busy: false, projects: [{ id: 'p', roots: [{ path: '/repo' }], createdAt: 100 }] }
  const [registered] = rows(projectCatalog(ready, pending, initial))
  assert.equal(registered.createdAt, new Date(100000).toISOString())
  assert.deepEqual(registered.sessionIds, ['codex:saved'])
  const removed = rows(projectCatalog({ ...pending, busy: false }, pending, initial))
  assert.deepEqual(removed.find(row => row.path === '/repo').sessionIds, ['codex:saved'])
})

test('有绝对工作目录的未归属顶层会话参加归组，并与原生登记区分', () => {
  const byId = {
    registered: { cwd: '/worktree' },
    loose: { cwd: '/repo', updatedAt: 300 },
    shared: { cwd: '/shared', updatedAt: 200 },
    child: { cwd: '/child', parentId: 'loose' },
    subagent: { cwd: '/subagent', origin: 'subagent' },
    relative: { cwd: 'relative' },
    unknown: {},
    retained: { cwd: '/retained-only' },
  }
  const groups = projectAggregateWorkspaceGroups([source('dsh'), source('grok')], [
    { items: [workspace('registration', '/repo', ['registered'], { title: '登记区' })], archivedSessionIds: [] },
    { items: [workspace('/shared', '/shared', ['agent'])], archivedSessionIds: [] },
  ], [
    { ids: Object.keys(byId).filter(id => id !== 'retained'), byId },
    { ids: ['agent'], byId: { agent: { cwd: '/shared' } } },
  ])

  assert.deepEqual(groups.map(({ row }) => [row.path, row.sessionIds]), [
    ['/repo', ['registered', 'loose']], ['/shared', ['shared', 'grok:agent']],
  ])
  assert.equal(groups[0].row.title, '登记区')
  assert.equal(groups[0].primary.nativeId, 'registration')
  assert.equal(groups[0].members[1].implicit, true)
  assert.deepEqual(groups[1].members[0], { sourceId: 'dsh', nativeId: 'aggregate-implicit:"/shared"',
    displayId: 'aggregate-implicit:"/shared"', path: '/shared', registered: false, implicit: true })
  assert.equal(groups[1].primary.sourceId, 'grok')
  assert.equal(groups[1].row.updatedAt, new Date(200).toISOString())
})

test('工作区置顶在独立页与合并行共享，保留已确认的别名并区分多根项目', () => {
  const dsh = ['dsh', [workspace('native', '/link')]]
  const codex = ['codex', [workspace('project:one', '/repo'), workspace('project:multi', '/repo', [], { roots: ['/repo', '/two'] })]]
  const aliases = { '/link': '/repo' }
  const all = project([dsh, codex], aliases)
  const directory = aggregateDirectoryWorkspaceId('/repo')
  const keys = workspacePreferenceKeys(all, 'aggregate')
  const pin = keys.get(directory)
  assert.equal(pin.workspaceId, workspacePreferenceKeys(project([dsh], aliases), 'dsh').get('native').workspaceId)
  assert.equal(pin.workspaceId, workspacePreferenceKeys(project([codex]), 'codex').get('project:one').workspaceId)
  assert.ok(pin.workspaceAliases.includes(JSON.stringify(['dsh', 'native'])))
  assert.ok(pin.workspaceAliases.includes(JSON.stringify(['aggregate', aggregateDirectoryWorkspaceId('/link')])))
  assert.notEqual(keys.get('codex:project:multi').workspaceId, pin.workspaceId)
  assert.equal(keys.get('codex:project:multi').workspaceId, workspacePreferenceKeys(project([codex]), 'codex').get('project:multi').workspaceId)
})

test('ACP 独立页按原行显示，同时与聚合页已确认的目录共享置顶', () => {
  const rows = [['mock', [workspace('/link', '/link')]]]
  const paths = { '/link': '/real' }
  const direct = workspacePreferenceKeys(project(rows), 'acp:mock', paths)
  const shared = workspacePreferenceKeys(project(rows, paths), 'aggregate')
  const key = direct.get(aggregateDirectoryWorkspaceId('/link'))
  assert.equal(key.workspaceId, shared.get(aggregateDirectoryWorkspaceId('/real')).workspaceId)
  assert.ok(key.workspaceAliases.includes(JSON.stringify(['acp:mock', aggregateDirectoryWorkspaceId('/link')])))
})
