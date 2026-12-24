// agy 的虚拟列表会回收行。同一个工具栏可以属于新轮次，只从当前渲染的步骤取最后一次模型回复。
function replyStep(toolbar, active) {
  if (toolbar.closest('[data-testid="side-question-panel"]')) return
  const key = Object.keys(toolbar).find(name => name.startsWith('__reactFiber$'))
  let fiber = toolbar[key]
  // DOM 保留的 Fiber 可能属于上一次提交。只用当前树对应的轮次，不沿旧行打开。
  if (fiber?.alternate) {
    let root = fiber
    while (root.return) root = root.return
    if (root.alternate && root.stateNode?.current === root.alternate) fiber = fiber.alternate
  }
  let step
  for (; fiber; fiber = fiber.return) {
    const props = fiber.memoizedProps
    if (step == null && Array.isArray(props?.steps)) {
      const last = props.steps.findLast(item => item?.step?.case === 'plannerResponse')
      step = last?.metadata?.sourceTrajectoryStepInfo?.stepIndex
    }
    if (step != null && props?.cascadeId) return active(props.cascadeId) ? step : undefined
  }
}

/** 复用官方操作行的文字和按钮交互。跨域页面仅报告触发位置，统计浮卡由 DSH 持有。 */
export function bindUsage(active, send) {
  let readings, label, frame, selected
  const life = new AbortController()
  const capture = { capture: true, signal: life.signal }
  const buttons = new Map()
  const selector = '[data-testid="cascade-system-message-toolbar"]'
  const observer = new MutationObserver(() => {
    frame ??= requestAnimationFrame(render)
  })
  function render() {
    frame = undefined
    if (!active()) return
    for (const [toolbar, button] of buttons) {
      if (!button.isConnected || !readings.has(replyStep(toolbar, active))) {
        button.remove()
        buttons.delete(toolbar)
      }
    }
    let visible = false
    for (const toolbar of document.querySelectorAll(selector)) {
      const step = replyStep(toolbar, active)
      if (!readings.has(step)) continue
      let button = buttons.get(toolbar)
      if (!button) {
        const row = toolbar.querySelector('button')?.parentElement
        if (!row) continue
        button = document.createElement('button')
        button.type = 'button'
        button.className = toolbar.querySelector('[data-screenshot-volatile]')?.className ?? ''
        button.classList.add('cursor-pointer', 'hover:text-foreground')
        button.setAttribute('aria-haspopup', 'dialog')
        button.addEventListener('click', () => {
          const current = replyStep(toolbar, active)
          if (!readings.has(current)) return
          const { left, right, top, bottom } = button.getBoundingClientRect()
          send(current, { left, right, top, bottom })
        })
        buttons.set(toolbar, button)
        row.append(button)
      }
      const text = readings.get(step)
      if (button.textContent !== text) button.textContent = text
      button.setAttribute('aria-label', label)
      button.setAttribute('aria-description', text)
      button.setAttribute('aria-expanded', String(selected === step))
      visible ||= selected === step
    }
    if (selected != null && !visible) send()
  }
  // iframe 内的点击和 Esc 不会冒泡到持有浮卡的父文档。
  document.addEventListener('pointerdown', event => {
    if (buttons.get(event.target.closest?.(selector)) !== event.target) send()
  }, capture)
  document.addEventListener('keydown', event => { if (event.key === 'Escape') send() }, capture)
  const moved = () => { if (selected != null) send() }
  document.addEventListener('scroll', moved, capture)
  window.addEventListener('resize', moved, capture)
  function clear() {
    observer.disconnect()
    if (frame != null) cancelAnimationFrame(frame)
    frame = undefined
    for (const button of buttons.values()) button.remove()
    buttons.clear()
  }
  return {
    close() { life.abort(); clear() },
    update(data) {
      selected = data.selected
      if (!data.steps.length) return clear()
      label = data.label
      readings = new Map(data.steps.map((step, i) => [step, data.readings?.[i] || label]))
      observer.observe(document.getElementById('root'), { childList: true, subtree: true })
      frame ??= requestAnimationFrame(render)
    },
  }
}
