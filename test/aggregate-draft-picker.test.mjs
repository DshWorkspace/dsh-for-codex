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
  const byId = Object.fromEntries(workspaces.flatMap(row => row.sessionIds.map(id => [id, { id, blank: true }])))
  if (current) byId[current] = { id: current, blank, retainedBy: { mainView: 1 } }
  const sessions = { list: observable({ byId }), scope: id => id }
  const combined = {
    sessions, workspaces: { list: observable({ items: workspaces }) },
    sessionIdentity: id => ({ sourceId: id.split(':')[0] }),
  }
  const picker = createAggregateDraftPicker(sources, combined, observable(undefined))
  const calls = []
  const navigation = {
    selection: observable({ sessionId: current }),
    startSession: (...args) => { calls.push(['start', ...args]) },
    async openWorkspace(workspaceId, adopt, options) {
      assert.equal(this, navigation)
      calls.push(['open', workspaceId, options])
      const target = workspaces.find(row => row.workspaceId === workspaceId)?.sessionIds
        .find(id => options?.agentPreset === 'harness:' + id.split(':')[0]) ?? 'new-draft'
      adopt?.(target)
      this.selection.set({ sessionId: target })
    },
  }
  const inputs = new Map()
  function input(id) {
    if (!inputs.has(id)) inputs.set(id, {
      state: observable({ phase: 'plain', draft: '', attachmentIds: [] }),
      notify: (level, text) => calls.push(['notify', id, level, text]),
    })
    return inputs.get(id)
  }
  function factoryOf(name) {
    assert.equal(name, 'conversation.content')
    return { inject: from => ({ moveDraft: to => {
      assert.equal(navigation.selection.getSnapshot().sessionId, from)
      calls.push(['move', from, to])
    } }) }
  }
  const scope = { uiWorkspace: navigation, conversation: { input: { for: input } }, slots: { hostFace: () => ({ factoryOf }) } }
  const choose = (id, sessionId = current) => picker.choose(scope, id, sessionId, key => key)
  return { picker, calls, navigation, sessions, sources, input, choose }
}

test('未选择工作区时先预览来源，再交给原生工作区创建流程', () => {
  const { picker, calls, navigation, sources, choose } = fixture()
  const stop = installDraftWorkspaceNavigation(navigation, picker)
  const observed = []
  const unsubscribe = picker.subscribe(() => observed.push(picker.getSnapshot()?.id))
  assert.deepEqual(picker.choices, sources.slice(0, 3))
  assert.equal(picker.getSnapshot(), sources[0])
  choose('grok')
  choose('retiring')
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

test('草稿切换来源沿用原工作区，选中目标前用原生搬移保留当前输入', async () => {
  const workspaceId = 'workspace:/project'
  const { picker, calls, navigation, sessions, sources, input, choose } = fixture({
    current: 'codex:blank', workspaces: [{ workspaceId, sessionIds: ['codex:blank', 'grok:blank'] }],
  })
  input('codex:blank').state.set({ phase: 'plain', draft: '问题', attachmentIds: ['image'] })
  await choose('codex')
  assert.deepEqual(calls, [])
  await choose('grok')
  assert.deepEqual(calls, [['open', workspaceId, { agentPreset: 'harness:grok' }], ['move', 'codex:blank', 'grok:blank']])
  assert.equal(navigation.selection.getSnapshot().sessionId, 'grok:blank')
  assert.equal(picker.getSnapshot(), sources[1])
  sessions.list.set({ byId: { 'grok:blank': { id: 'grok:blank', blank: true, retainedBy: { mainView: 1 } } } })
  assert.equal(picker.getSnapshot(), sources[2])
  assert.equal(picker.sourceForSession('grok:blank'), sources[2])
})

test('聚合来源切换遇到两份草稿保留原选择并提示，空输入可以进入目标草稿', async () => {
  const from = 'grok:blank', to = 'codex:blank'
  const { choose, input, calls, navigation } = fixture({ current: from, workspaces: [{ workspaceId: 'repo', sessionIds: [from, to] }] })
  input(from).state.set({ phase: 'plain', draft: '', attachmentIds: ['only-file'] })
  input(to).state.set({ phase: 'plain', draft: '之前的文字', attachmentIds: [] })
  await choose('codex')
  assert.equal(navigation.selection.getSnapshot().sessionId, from)
  assert.deepEqual(calls.at(-1), ['notify', from, 'error', 'draftConflict'])
  input(from).state.set({ phase: 'plain', draft: '', attachmentIds: [] })
  await choose('codex')
  assert.equal(navigation.selection.getSnapshot().sessionId, to)
  assert.ok(!calls.some(([method]) => method === 'move'))
})

test('切换等待期间开始发送或目标已经转为历史，不能搬移草稿', async () => {
  const from = 'codex:blank', to = 'grok:blank'
  const { choose, input, calls, navigation, sessions } = fixture({ current: from, workspaces: [{ workspaceId: 'repo', sessionIds: [from, to] }] })
  const open = navigation.openWorkspace.bind(navigation)
  navigation.openWorkspace = (...args) => Promise.resolve().then(() => open(...args))
  const pending = choose('grok')
  input(from).state.set({ phase: 'sending', draft: '正在发送', attachmentIds: [] })
  await pending
  assert.equal(navigation.selection.getSnapshot().sessionId, from)
  input(from).state.set({ phase: 'plain', draft: '未发送', attachmentIds: [] })
  const again = choose('grok')
  sessions.list.set({ byId: { ...sessions.list.getSnapshot().byId, [to]: { id: to, blank: false } } })
  await again
  assert.equal(navigation.selection.getSnapshot().sessionId, from)
  assert.ok(!calls.some(([method]) => method === 'move'))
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
  const { picker, calls, navigation, sources, choose } = fixture({ current: 'codex:blank' })
  installDraftWorkspaceNavigation(navigation, picker)
  assert.equal(picker.sourceForSession('codex:blank'), sources[1])
  choose('grok')
  assert.equal(picker.sourceForSession('codex:blank'), sources[2])
  assert.equal(picker.getSnapshot(), sources[2])
  navigation.openWorkspace('target', () => assert.fail('不搬走另一来源的草稿'))
  assert.deepEqual(calls.at(-1), ['open', 'target', { agentPreset: 'harness:grok' }])
})

test('历史会话保持所属来源，显式 preset 继续原样交给原生导航', () => {
  const { picker, calls, navigation, sources, choose } = fixture({ current: 'codex:history', blank: false })
  installDraftWorkspaceNavigation(navigation, picker)
  choose('grok')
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
