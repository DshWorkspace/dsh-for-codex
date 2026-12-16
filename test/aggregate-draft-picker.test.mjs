import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAggregateDraftPicker, installDraftWorkspaceNavigation } from '../src/client/native-dsh/aggregate-draft-picker.js'

function observable(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    set(next) {
      value = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function fixture({ current, workspaces = [], blank = true } = {}) {
  const sources = [
    { id: 'dsh', name: 'DSH' }, { id: 'codex', name: 'Codex' },
    { id: 'grok', name: 'Grok' }, { id: 'retiring', name: 'Disabled Agent', retiring: true },
  ]
  const sessions = { list: observable({ byId: current ? {
    [current]: { id: current, blank, retainedBy: { mainView: 1 } },
  } : {} }) }
  const combined = {
    sessions, workspaces: { list: observable({ items: workspaces }) },
    sessionIdentity: id => ({ sourceId: id.split(':')[0] }),
  }
  const picker = createAggregateDraftPicker(sources, combined, observable(undefined))
  const calls = []
  const navigation = {
    startSession: (...args) => { calls.push(['start', ...args]) },
    openWorkspace(workspaceId, adopt, options) {
      assert.equal(this, navigation)
      calls.push(['open', workspaceId, options])
      adopt?.('new-draft')
    },
  }
  return { picker, calls, navigation, sessions, sources }
}

test('未选择工作区时先预览来源，再交给原生工作区创建流程', () => {
  const { picker, calls, navigation, sources } = fixture()
  const stop = installDraftWorkspaceNavigation(navigation, picker)
  const observed = []
  const unsubscribe = picker.subscribe(() => observed.push(picker.getSnapshot()?.id))
  assert.deepEqual(picker.choices, sources.slice(0, 3))
  assert.equal(picker.getSnapshot(), sources[0])
  picker.choose(navigation, 'grok')
  picker.choose(navigation, 'retiring')
  assert.equal(picker.getSnapshot(), sources[2])
  assert.deepEqual(observed, ['grok'])
  assert.deepEqual(calls, [])
  const adopted = []
  navigation.openWorkspace('new-folder', id => adopted.push(id))
  assert.deepEqual(calls, [['open', 'new-folder', { agentPreset: 'harness:grok' }]])
  assert.deepEqual(adopted, ['new-draft'])
  unsubscribe()
  stop()
  navigation.openWorkspace('native-default')
  assert.deepEqual(calls.at(-1), ['open', 'native-default', undefined])
})

test('草稿切换来源沿用原工作区，并从实际打开的草稿读取预览', () => {
  const workspaceId = 'workspace:/project'
  const { picker, calls, navigation, sessions, sources } = fixture({
    current: 'codex:blank', workspaces: [{ workspaceId, sessionIds: ['codex:blank', 'grok:blank'] }],
  })
  picker.choose(navigation, 'codex', 'codex:blank')
  assert.deepEqual(calls, [])
  picker.choose(navigation, 'grok', 'codex:blank')
  assert.deepEqual(calls, [['start', workspaceId, { agentPreset: 'harness:grok' }]])
  assert.equal(picker.getSnapshot(), sources[1])
  sessions.list.set({ byId: { 'grok:blank': { id: 'grok:blank', blank: true, retainedBy: { mainView: 1 } } } })
  assert.equal(picker.getSnapshot(), sources[2])
  assert.equal(picker.sourceForSession('grok:blank'), sources[2])
})

test('全局新建保留原生回退，工作区行的新建保留指定的工作区', () => {
  const { picker, calls, navigation, sources } = fixture()
  picker.start(navigation, 'codex')
  assert.deepEqual(calls.at(-1), ['start', undefined, { agentPreset: 'harness:codex' }])
  assert.equal(picker.getSnapshot(), sources[1])
  picker.start(navigation, 'grok', 'workspace:/another')
  assert.deepEqual(calls.at(-1), ['start', 'workspace:/another', { agentPreset: 'harness:grok' }])
})

test('遗留空草稿暂选来源时更新行和空态预览，创建时保留原来源的草稿', () => {
  const { picker, calls, navigation, sources } = fixture({ current: 'codex:blank' })
  installDraftWorkspaceNavigation(navigation, picker)
  assert.equal(picker.sourceForSession('codex:blank'), sources[1])
  picker.choose(navigation, 'grok', 'codex:blank')
  assert.equal(picker.sourceForSession('codex:blank'), sources[2])
  assert.equal(picker.getSnapshot(), sources[2])
  navigation.openWorkspace('target', () => assert.fail('不搬走另一来源的草稿'))
  assert.deepEqual(calls.at(-1), ['open', 'target', { agentPreset: 'harness:grok' }])
})

test('历史会话保持所属来源，显式 preset 继续原样交给原生导航', () => {
  const { picker, calls, navigation, sources } = fixture({ current: 'codex:history', blank: false })
  installDraftWorkspaceNavigation(navigation, picker)
  picker.choose(navigation, 'grok', 'codex:history')
  assert.deepEqual(calls, [])
  assert.equal(picker.sourceForSession('codex:history'), sources[1])
  assert.equal(picker.getSnapshot(), sources[1])
  navigation.openWorkspace('from-history')
  navigation.openWorkspace('explicit', undefined, { agentPreset: 'native-preset' })
  assert.deepEqual(calls, [['open', 'from-history', undefined], ['open', 'explicit', { agentPreset: 'native-preset' }]])
})

test('跨来源选模型等待同一工作区的目标草稿，导航被替代时不再返回原目标', async () => {
  const { picker, calls, navigation, sessions } = fixture({ current: 'dsh:live', blank: false,
    workspaces: [{ workspaceId: 'repo', sessionIds: ['dsh:live'] }] })
  navigation.selection = observable({ sessionId: 'codex:blank' })
  navigation.openWorkspace = (id, before, options) => {
    calls.push([id, options.agentPreset])
    before('codex:blank')
  }
  sessions.using = async (id, options, apply) => apply({ binding: { session: { getSnapshot: () => ({ blank: true }) } } })
  assert.equal(await picker.openDraft(navigation, 'codex', 'repo'), 'codex:blank')
  navigation.selection.set({ sessionId: 'dsh:live' })
  assert.equal(await picker.openDraft(navigation, 'codex', 'repo'), undefined)
  assert.equal(await picker.openDraft(navigation, 'retiring', 'repo'), undefined)
  assert.deepEqual(calls, [['repo', 'harness:codex'], ['repo', 'harness:codex']])
})
