import assert from 'node:assert/strict'
import test from 'node:test'
import { filterWorkspaceRows, toggleWorkspaceAgent, workspaceSessionFilter } from '../src/client/native-dsh/aggregate-workspace-filter.js'

const ordinary = { retainedBy: {} }
const list = {
  ids: ['codex:a', 'codex:archive', 'codex:old-draft', 'agent:b', 'agent:draft'],
  byId: {
    'codex:a': ordinary, 'codex:archive': ordinary, 'agent:b': ordinary,
    'codex:old-draft': { blank: true, retainedBy: {} },
    'agent:draft': { blank: true, retainedBy: { mainView: 1 } },
  },
}
const rows = [
  { workspaceId: 'registered', sessionIds: ['codex:a'] },
  { workspaceId: 'empty-registered', sessionIds: [] },
  { workspaceId: 'archive-directory', sessionIds: ['codex:archive'] },
  { workspaceId: 'old-draft-directory', sessionIds: ['codex:old-draft'] },
  { workspaceId: 'draft-directory', sessionIds: ['agent:draft'] },
  { workspaceId: 'ordinary-directory', sessionIds: ['agent:b'] },
]
const archiveIds = ['codex:archive']
const targets = {
  registered: [{ sourceId: 'agent', registered: true }],
  'empty-registered': [{ sourceId: 'codex', registered: true }, { sourceId: 'agent', registered: false }],
  'archive-project': [{ sourceId: 'codex', registered: true }],
  'old-draft-directory': [{ sourceId: 'agent', registered: true }],
}

function filtered(selection, archivedFilter = 'default', items = rows, sessions = list) {
  return filterWorkspaceRows(items, sessions, id => selection.includes(id.split(':')[0]),
    { archivedSessionIds: archiveIds, archivedFilter }, selection, id => targets[id] ?? [])
}

test('逐项切换按来源稳定 ID 存储，清空与默认全部有不同含义', () => {
  const available = ['dsh', 'codex', 'agent']
  const selected = toggleWorkspaceAgent(null, available, 'agent')
  assert.deepEqual(selected, ['dsh', 'codex'])
  assert.deepEqual(toggleWorkspaceAgent(selected, ['dsh', 'agent'], 'dsh'), ['codex'])
  assert.deepEqual(toggleWorkspaceAgent(['codex'], available, 'codex'), [])
  assert.deepEqual(toggleWorkspaceAgent([], available, 'agent'), ['agent'])
})

test('清空筛选隐藏所有项目并保留扁平列表的草稿预览', () => {
  const matches = () => false
  const visible = workspaceSessionFilter(list, matches)
  assert.deepEqual(list.ids.filter(visible), ['agent:draft'])
  assert.deepEqual(filtered([]), [])
  assert.strictEqual(list.byId['codex:a'], ordinary)
})

test('空工作区按登记来源保留，只有草稿时登记来源和草稿来源都可命中', () => {
  assert.deepEqual(filtered(['codex']).map(row => row.workspaceId),
    ['registered', 'empty-registered', 'old-draft-directory'])
  const agent = filtered(['agent'])
  assert.deepEqual(agent.map(row => row.workspaceId), ['old-draft-directory', 'draft-directory', 'ordinary-directory'])
  assert.deepEqual(agent[0].sessionIds, [])
  assert.deepEqual(filtered(['codex', 'agent']).map(row => row.workspaceId),
    ['registered', 'empty-registered', 'old-draft-directory', 'draft-directory', 'ordinary-directory'])
})

test('已有正式会话时仍按可见会话筛选，仅已归档不显示空工作区和草稿', () => {
  assert.deepEqual(filtered(['codex'], 'show').map(row => row.workspaceId),
    ['registered', 'empty-registered', 'archive-directory', 'old-draft-directory'])
  assert.deepEqual(filtered(['codex', 'agent'], 'only').map(row => row.workspaceId), ['archive-directory'])
  const mixed = [{ workspaceId: 'registered', sessionIds: ['codex:a', 'agent:b'] }]
  assert.deepEqual(filtered(['agent'], 'default', mixed)[0].sessionIds, ['agent:b'])
})

test('归档最后一条对话后按登记或草稿来源保留工作区，仅由归档会话推断的目录仍隐藏', () => {
  const project = { workspaceId: 'archive-project', sessionIds: ['codex:archive'] }
  const inferred = { workspaceId: 'archive-directory', sessionIds: ['codex:archive'] }
  assert.deepEqual(filtered(['codex'], 'default', [project]), [project])
  assert.deepEqual(filtered(['agent'], 'default', [project]), [])
  assert.deepEqual(filtered(['codex'], 'default', [inferred]), [])
  assert.deepEqual(filtered(['codex'], 'only', [inferred]), [inferred])

  const withDraft = { ...inferred, sessionIds: [...inferred.sessionIds, 'codex:old-draft'] }
  assert.deepEqual(filtered(['codex'], 'default', [withDraft]), [withDraft])
  const mixed = { ...project, sessionIds: [...project.sessionIds, 'agent:b'] }
  assert.deepEqual(filtered(['codex'], 'default', [mixed]), [])
  assert.deepEqual(filtered(['codex'], 'show', [mixed]).map(row => row.sessionIds), [['codex:archive']])
})

test('切走后保留只有草稿的工作区，其他来源的正式会话不能借旧草稿通过筛选', () => {
  const switching = { ...list, byId: {
    'agent:draft': list.byId['agent:draft'],
    ...list.byId,
    'codex:old-draft': { blank: true, retainedBy: { mainView: 1 } },
  } }
  const mixed = { workspaceId: 'mixed', sessionIds: ['agent:b', 'codex:old-draft'] }
  const visible = filtered(['codex'], 'default', [...rows, mixed], switching)
  assert.deepEqual(visible.map(row => row.workspaceId), ['registered', 'empty-registered', 'old-draft-directory'])
})
