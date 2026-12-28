import { useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'

const occurrence = '[data-codex-history-view]'
const anchorAttribute = 'data-chat-anchor-key'
const visible = ':not([hidden]):not([hidden] *)'

function readingAnchor(scope, column, viewport) {
  const { ownerDocument } = column
  const bounds = column.getBoundingClientRect()
  const left = Math.max(0, viewport.left, bounds.left)
  const right = Math.min(ownerDocument.documentElement.clientWidth, viewport.right, bounds.right)
  const top = Math.max(0, viewport.top)
  const height = Math.min(viewport.bottom, ownerDocument.documentElement.clientHeight) - top
  if (right <= left || height <= 1) return undefined

  const x = (left + right) / 2
  for (const y of [top + 1, top + Math.min(96, height / 5)]) {
    for (const element of ownerDocument.elementsFromPoint(x, y)) {
      const row = element.closest(`[${anchorAttribute}]`)
      if (row && row.closest(occurrence) === scope && column.contains(row) &&
        !row.closest('[hidden]') && row.dataset.chatFlowKind !== 'turn-process') return row
    }
  }
}

function historyColumn(scope) {
  const column = scope?.querySelector('[data-chat-flow]')
  if (column?.closest(occurrence) === scope) return column
}

/** 分组可能重新挂载同一行。只在当前聊天列内按原生锚点补偿剩余位移。 */
function alignHistoryAnchor(scope, column, { anchorKey, anchorTop }, row) {
  if (!column.isConnected) return
  const current = row && column.contains(row) && !row.closest('[hidden]') ? row : column.querySelector(
    `[${anchorAttribute}="${column.ownerDocument.defaultView.CSS.escape(anchorKey)}"]${visible}`,
  )
  if (current?.closest(occurrence) !== scope) return
  const scroller = scope.closest('[data-conversation-scroll]') ?? column.parentElement
  const delta = current.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchorTop
  // 浏览器已经做过滚动锚定时，两次测量的差值为零。
  if (Math.abs(delta) > 0.5) scroller.scrollTop += delta
}

/** ChatView 先恢复缓存会话，正文和右栏随后应用列宽。只跟随本次恢复带来的布局过渡。 */
export function restoreHistoryPosition(scope, chatScroll, signal) {
  const position = chatScroll.read()
  if (!position) return
  let interrupted = false
  queueMicrotask(() => {
    if (signal.aborted || chatScroll.read() !== position) return
    const column = historyColumn(scope)
    if (!column) return
    function align() {
      if (interrupted || signal.aborted || !column.isConnected) return
      // 过渡期间 DSH 会采样中间宽度下的滚动位置。始终按起始锚点补偿，直到原生布局撤掉动画标记。
      alignHistoryAnchor(scope, column, position)
      if (column.closest('[data-animating]')) requestAnimationFrame(align)
    }
    align()
  })
  return () => { interrupted = true }
}

/** 记录这一批发布前的原生聊天位置，在同一次布局中补偿旧内容的位移。 */
export function preserveHistoryPrepend(scope, publish, { manual = false } = {}) {
  const column = historyColumn(scope)
  if (!column) return publish()
  const tail = column.closest('[data-chat-following-tail]')
  if (!manual && tail?.closest(occurrence) === scope) return publish()
  const scroller = scope.closest('[data-conversation-scroll]') ?? column.parentElement
  const viewport = scroller.getBoundingClientRect()
  const row = (scroller.scrollTop > 0.5 ? readingAnchor(scope, column, viewport) : undefined) ??
    column.querySelector(`[data-chat-paging-anchor]:not(:empty)${visible}`)
  const key = row?.dataset.chatAnchorKey
  if (!key) return publish()

  const anchorTop = row.getBoundingClientRect().top - viewport.top
  const result = flushSync(publish)
  alignHistoryAnchor(scope, column, { anchorKey: key, anchorTop }, row)
  return result
}

/** 原生 ChatView 持有阅读位置并处理主动跳转，插件只补偿布局和历史发布引起的位移。 */
export function useHistoryViewport(session, chatScroll) {
  const scope = useRef(null)
  useLayoutEffect(() => {
    if (!session) return
    const listeners = new AbortController()
    const stopRestore = restoreHistoryPosition(scope.current, chatScroll, listeners.signal)
    let busyUntil = 0
    const input = () => { stopRestore?.(); busyUntil = performance.now() + 150 }
    // 输入栏和侧栏不在聊天列内。只观察实际用户输入，避免自动滚动和锚点补偿反复延后补页。
    for (const type of ['keydown', 'input', 'wheel', 'touchmove', 'pointerdown']) {
      window.addEventListener(type, input, { capture: true, passive: true, signal: listeners.signal })
    }
    const detach = session.attachHistoryView({
      prepend: (publish, options) => preserveHistoryPrepend(scope.current, publish, options),
      interacting: () => performance.now() < busyUntil,
    })
    return () => { listeners.abort(); detach() }
  }, [session])

  function onClickCapture(event) {
    const button = event.target.closest?.('[data-chat-history] button')
    const view = scope.current
    if (!view || !button || button.disabled || button.closest(occurrence) !== view) return
    // 流式读取会接管这次点击。偏好尚未加载时让原生按钮沿用自己的分页行为。
    if (session.startEarlier() === true) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return { ref: scope, onClickCapture }
}
