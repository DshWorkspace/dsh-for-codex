import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindSidebar, watchSidebarTimes } from '../src/agy-hub/sidebar.js'

test('常驻侧栏按官方组件刷新相对时间，后台暂停，返回前台时使用最新活动', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 })
  const controller = new AbortController()
  const doc = new EventTarget()
  const previous = globalThis.document
  globalThis.document = doc
  t.after(() => { controller.abort(); globalThis.document = previous })
  const clock = { textContent: 'now', __reactFiber$test: { return: {
    memoizedProps: { timeMs: 10000 }, return: { memoizedProps: { cascadeId: 'a' } },
    type: ({ timeMs }) => ({ type: 'span', props: { children: String(Date.now() - timeMs) } }),
  } } }
  const other = { textContent: '不变' }
  doc.querySelectorAll = () => [clock, other]
  const item = { lastModifiedTime: { seconds: 10n } }
  const store = { getState: () => ({ trajectorySummaries: { summaries: { a: item } } }) }
  watchSidebarTimes(store, controller.signal)
  t.mock.timers.tick(60000)
  assert.equal(clock.textContent, '60000')
  doc.hidden = true
  t.mock.timers.tick(60000)
  assert.equal(clock.textContent, '60000')
  item.lastModifiedTime = { seconds: 120n }
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(clock.textContent, '10000')
  assert.equal(other.textContent, '不变')
  controller.abort()
  t.mock.timers.tick(60000)
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(clock.textContent, '10000')
})

function row(id, change) {
  return { id, title: id, modified: 2000, running: false, steps: 2, project: 'p', type: 4, source: 0,
    workspaces: ['file:///work'], ...change }
}

function page(t, initial = {}) {
  let state = { summaries: {}, externalSummaries: {}, hasLoadedInitialSummaries: true, ...initial }
  let selected, count = 0
  const listeners = new Set()
  function update(change) {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }
  const store = {
    getState: () => ({ trajectorySummaries: state }),
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback) },
    dispatch({ type, payload: { updates, deletes } }) {
      assert.equal(type, 'trajectorySummaries/applyStreamBatch')
      count++
      const summaries = { ...state.summaries }
      for (const [id, info] of updates) summaries[id] = info
      for (const id of deletes) delete summaries[id]
      update({ summaries })
    },
  }
  const binding = bindSidebar(store, () => selected, assert.fail)
  t.after(binding.close)
  return {
    update, get: id => state.summaries[id], count: () => count, ...binding,
    select(id) { selected = id; update({}) },
    change(item) { binding.receive({ updates: [item], deletes: [] }) },
  }
}

test('先等 Hub 快照，按原生 ID 补入、更新、撤回，官方重发快照不产生派发循环', async t => {
  const p = page(t, { snapshotInFlight: true })
  const original = row('one')
  p.receive({ snapshot: [original] })
  await Promise.resolve()
  assert.equal(p.count(), 0)
  p.update({ snapshotInFlight: false })
  await Promise.resolve()
  const item = p.get('one')
  assert.equal(item.trajectoryMetadata.projectId, 'p')
  assert.equal(item.workspaces[0].workspaceFolderAbsoluteUri, 'file:///work')
  assert.equal(item.lastModifiedTime.seconds, 2n)
  assert.equal(p.count(), 1)
  p.receive({ snapshot: [original] })
  await Promise.resolve()
  assert.equal(p.count(), 1)
  p.change(row('one', { title: 'new' }))
  await Promise.resolve()
  assert.equal(p.get('one').annotations.title, 'new')
  p.update({ summaries: {}, snapshotInFlight: true })
  await Promise.resolve()
  assert.equal(p.get('one'), undefined)
  p.update({ snapshotInFlight: false })
  await Promise.resolve()
  assert.equal(p.get('one').annotations.title, 'new')
  p.receive({ snapshot: [] })
  await Promise.resolve()
  assert.equal(p.get('one'), undefined)
  assert.equal(p.count(), 4)
})

test('不移除当前会话和官方接手的真实会话，不把远端记录当成本地缺项', async t => {
  const p = page(t, { externalSummaries: { remote: {} } })
  p.receive({ snapshot: [row('selected'), row('adopted'), row('remote')] })
  await Promise.resolve()
  assert.equal(p.get('remote'), undefined)
  p.select('selected')
  const native = { ...p.get('adopted'), trajectoryId: 'loaded' }
  p.update({ summaries: { selected: p.get('selected'), adopted: native } })
  p.receive({ updates: [], deletes: ['selected', 'adopted'] })
  await Promise.resolve()
  assert.ok(p.get('selected'))
  assert.equal(p.get('adopted'), native)
  p.select(undefined)
  await Promise.resolve()
  assert.equal(p.get('selected'), undefined)
  assert.equal(p.get('adopted'), native)
})

test('外部运行状态可结束，磁盘旧记录不能清除 Hub 自己的审批、运行或未读状态', async t => {
  const item = { annotations: { pinned: true, markedAsUnread: true, title: '原题' }, status: 1, stepCount: 2,
    lastModifiedTime: { seconds: 2n, nanos: 0 } }
  const waiting = { ...item, status: 2, waitingSteps: [{ step: 1 }] }
  const p = page(t, { summaries: { native: item, waiting, ongoing: { ...item, status: 2 },
    newer: { ...item, stepCount: 8 }, archived: { ...item, annotations: { archived: true } } } })
  p.receive({ snapshot: [row('native', { title: '外部标题', running: true }), row('waiting'), row('ongoing'),
    row('newer'), row('archived')] })
  await Promise.resolve()
  assert.equal(p.get('native').status, 2)
  assert.deepEqual(p.get('native').annotations, { ...item.annotations, title: '外部标题' })
  assert.equal(p.get('waiting').status, 2)
  assert.equal(p.get('waiting').waitingSteps, waiting.waitingSteps)
  assert.equal(p.get('ongoing').status, 2)
  assert.equal(p.get('newer').annotations.title, '原题')
  assert.equal(p.get('archived').annotations.archived, true)
  p.change(row('native', { modified: 3000, steps: 4 }))
  await Promise.resolve()
  assert.equal(p.get('native').status, 1)
  assert.equal(p.get('native').stepCount, 4)
  assert.equal(p.get('native').lastModifiedTime.seconds, 3n)
  p.receive({ snapshot: [] })
  await Promise.resolve()
  assert.ok(p.get('native'))
})

test('正在查看或编辑时延迟合并，预览不覆盖原生标题，更新时间不倒退', async t => {
  const original = { status: 1, stepCount: 1, annotations: { title: '已有标题' }, lastModifiedTime: { seconds: 1n, nanos: 0 } }
  const p = page(t, { summaries: { a: original, b: original }, pendingAnnotations: { b: [{}] } })
  p.select('a')
  p.receive({ snapshot: [row('a', { preview: true, lastInput: 1800 }), row('b')] })
  await Promise.resolve()
  assert.equal(p.count(), 0)
  p.select(undefined)
  p.update({ pendingAnnotations: {} })
  await Promise.resolve()
  assert.equal(p.get('a').annotations.title, '已有标题')
  assert.equal(p.get('a').lastUserInputTime.nanos, 800000000)
  assert.equal(p.get('b').annotations.title, 'b')
  p.change(row('a', { title: '过期', modified: 900 }))
  await Promise.resolve()
  assert.equal(p.get('a').annotations.title, '已有标题')
  assert.equal(p.count(), 1)
})

test('不兼容的官方状态停用本页同步，不反复派发', async () => {
  let calls = 0, failures = 0, closed = false
  const store = {
    getState: () => ({ trajectorySummaries: { summaries: {} } }),
    dispatch() { calls++ },
    subscribe() { return () => { closed = true } },
  }
  const binding = bindSidebar(store, () => undefined, () => failures++)
  binding.receive({ snapshot: [row('a')] })
  await Promise.resolve()
  binding.receive({ snapshot: [row('b')] })
  await Promise.resolve()
  assert.ok(closed)
  assert.equal(failures, 1)
  assert.equal(calls, 0)
})
