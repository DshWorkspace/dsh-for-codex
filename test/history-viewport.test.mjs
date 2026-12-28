import assert from 'node:assert/strict'
import test from 'node:test'
import { preserveHistoryPrepend, restoreHistoryPosition } from '../src/client/native-dsh/history-viewport.js'
import { afterHistoryPaint } from '../src/client/history-pages.js'

test('历史预读在连续输入间隙恢复，持续滚动也不会饿死补页，离开后取消等待', async t => {
  const original = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  t.after(() => Object.assign(globalThis, original))
  const frames = new Map()
  let now = 0
  let sequence = 0
  globalThis.requestAnimationFrame = callback => { frames.set(++sequence, callback); return sequence }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  t.mock.method(performance, 'now', () => now)
  function tick(time) {
    now = time
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(time) }
  }
  const lifetime = new AbortController()
  let busy = true
  const wait = () => afterHistoryPaint(lifetime.signal, () => busy)
  const first = wait()
  tick(16)
  tick(32)
  assert.equal(frames.size, 1)
  busy = false
  tick(48)
  await first
  busy = true
  const continuing = wait()
  tick(64)
  tick(1000)
  assert.equal(frames.size, 0)
  await continuing
  const cancelled = wait()
  tick(1016)
  lifetime.abort()
  await cancelled
  assert.equal(frames.size, 0)
})

function viewport({ following = false, nested = false } = {}) {
  const bounds = { top: 30, bottom: 430, left: 0, right: 500 }
  const scroller = { scrollTop: 100, getBoundingClientRect: () => bounds }
  let visible
  const scope = { closest: () => scroller, querySelector: () => column }
  const embedded = { dataset: { chatAnchorKey: 'embedded-turn' }, getBoundingClientRect: () => ({ top: 30 }),
    closest(selector) { return selector === '[data-chat-anchor-key]' ? this : selector === '[data-codex-history-view]' ? embedded : null } }
  const column = {
    isConnected: true,
    closest: selector => selector === '[data-codex-history-view]' ? scope : following ? { closest: () => scope } : null,
    contains: node => node === visible || node === embedded,
    getBoundingClientRect: () => bounds,
    querySelector: selector => selector.startsWith('[data-chat-anchor-key=') &&
      !selector.startsWith(`[data-chat-anchor-key="${visible.dataset.chatAnchorKey}"]`) ? null : visible,
    ownerDocument: { elementsFromPoint: () => nested ? [embedded, visible] : [visible], documentElement: { clientWidth: 500, clientHeight: 500 },
      defaultView: { CSS: { escape: value => value } } },
  }
  function row(key, position) {
    visible = {
      dataset: { chatAnchorKey: key }, position,
      closest(selector) { return selector === '[data-chat-anchor-key]' ? this : selector === '[data-codex-history-view]' ? scope : null },
      getBoundingClientRect() { return { top: this.position - scroller.scrollTop } },
    }
    return visible
  }
  return { scope, scroller, row }
}

test('切回会话后按最终列宽恢复原生消息在视口内的位置，只补偿浏览器尚未处理的位移', async () => {
  const { scope, scroller, row } = viewport()
  const current = row('reply', 123)
  const position = { anchorKey: 'reply', anchorTop: -7, scrollTop: 100 }
  restoreHistoryPosition(scope, { read: () => position }, new AbortController().signal)
  // ChatView 已按初始宽度定位，随后同一轮布局应用正文宽度，上方少了两行。
  current.position -= 48
  scroller.scrollTop -= 12
  await Promise.resolve()
  assert.equal(current.getBoundingClientRect().top, 23)
  assert.equal(scroller.scrollTop, 52)
})

test('侧栏过渡中的重新换行保留最初阅读锚点，完成或用户接手后停止补偿', async t => {
  const original = globalThis.requestAnimationFrame
  t.after(() => { globalThis.requestAnimationFrame = original })
  for (const interrupt of [false, true]) {
    const frames = []
    globalThis.requestAnimationFrame = run => frames.push(run)
    const { scope, scroller, row } = viewport()
    const column = scope.querySelector()
    let animating = true
    const closest = column.closest
    column.closest = selector => selector === '[data-animating]' && animating ? {} : closest(selector)
    const current = row('reply', 123)
    let position = { anchorKey: 'reply', anchorTop: -7, scrollTop: 100 }
    const stop = restoreHistoryPosition(scope, { read: () => position }, t.signal)
    await Promise.resolve()
    // 原生 scrollend 在侧栏宽度变化中途会采样另一个段落。
    position = { anchorKey: 'other', anchorTop: 12, scrollTop: 100 }
    current.position += 180
    frames.shift()?.()
    assert.equal(current.getBoundingClientRect().top, 23)
    if (interrupt) {
      stop()
      scroller.scrollTop = 190
    }
    animating = false
    current.position -= 48
    frames.shift()?.()
    assert.equal(scroller.scrollTop, interrupt ? 190 : 232)
    assert.equal(frames.length, 0)
  }
})

test('切回会话后不覆盖新跳转、底部跟随或已释放的视图，也不借用其他消息', async () => {
  for (const change of ['navigate', 'tail', 'unmount', 'missing']) {
    const { scope, scroller, row } = viewport()
    const view = new AbortController()
    let position = change === 'tail' ? null : { anchorKey: 'reply', anchorTop: -7, scrollTop: 100 }
    row('reply', 123)
    restoreHistoryPosition(scope, { read: () => position }, view.signal)
    if (change === 'navigate') position = { anchorKey: 'reply', anchorTop: -37, scrollTop: 130 }
    if (change === 'unmount') view.abort()
    row(change === 'missing' ? 'other' : 'reply', 75)
    scroller.scrollTop = 130
    await Promise.resolve()
    assert.equal(scroller.scrollTop, 130, change)
  }
})

test('each history prepend keeps the row currently being read in place', () => {
  const { scope, scroller, row } = viewport()
  const first = row('current-turn', 123)
  preserveHistoryPrepend(scope, () => { first.position += 510 })
  assert.equal(first.getBoundingClientRect().top, 23)

  scroller.scrollTop -= 175
  const next = row('another-turn', 463)
  preserveHistoryPrepend(scope, () => { next.position += 240 })
  assert.equal(next.getBoundingClientRect().top, 28)
})

test('a history prepend does not repeat browser scroll anchoring', () => {
  const { scope, scroller, row } = viewport()
  const current = row('current-turn', 123)
  preserveHistoryPrepend(scope, () => {
    current.position += 200
    scroller.scrollTop += 200
  })
  assert.equal(scroller.scrollTop, 300)
})

test('a history prepend can retain an anchor that remounts under another group', () => {
  const { scope, scroller, row } = viewport()
  row('current-turn', 123)
  preserveHistoryPrepend(scope, () => { row('current-turn', 323) })
  assert.equal(scroller.scrollTop, 300)
})

test('the native viewport keeps ownership when it follows the tail', () => {
  const { scope, scroller, row } = viewport({ following: true })
  const current = row('current-turn', 123)
  let published = 0
  preserveHistoryPrepend(scope, () => { published++; current.position += 200 })
  assert.equal(published, 1)
  assert.equal(scroller.scrollTop, 100)
})

test('manual history leaves a short tail-followed conversation at the current row', () => {
  const { scope, scroller, row } = viewport({ following: true })
  const current = row('current-turn', 123)
  preserveHistoryPrepend(scope, () => { current.position += 200 }, { manual: true })
  assert.equal(scroller.scrollTop, 300)
})

test('a history prepend ignores anchors owned by an embedded conversation', () => {
  const { scope, scroller, row } = viewport({ nested: true })
  const current = row('current-turn', 123)
  preserveHistoryPrepend(scope, () => { current.position += 200 })
  assert.equal(scroller.scrollTop, 300)
})
