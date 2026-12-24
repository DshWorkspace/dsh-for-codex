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

/** 官方操作行只负责发出打开请求。允许展示的原生步骤由当前 DSH 会话确认。 */
export function bindUsage(active, send) {
  let steps, label, frame
  const buttons = new Map()
  const selector = '[data-testid="cascade-system-message-toolbar"]'
  const observer = new MutationObserver(() => {
    frame ??= requestAnimationFrame(render)
  })
  function render() {
    frame = undefined
    if (!active()) return
    for (const [toolbar, button] of buttons) {
      if (!button.isConnected || !steps.has(replyStep(toolbar, active))) {
        button.remove()
        buttons.delete(toolbar)
      }
    }
    for (const toolbar of document.querySelectorAll(selector)) {
      if (buttons.has(toolbar) || !steps.has(replyStep(toolbar, active))) continue
      const row = toolbar.querySelector('button')?.parentElement
      if (!row) continue
      const button = document.createElement('button')
      button.type = 'button'
      button.className = toolbar.querySelector('[data-screenshot-volatile]')?.className ?? ''
      button.textContent = label
      button.setAttribute('aria-haspopup', 'dialog')
      button.addEventListener('click', () => {
        const step = replyStep(toolbar, active)
        if (steps.has(step)) send(step)
      })
      buttons.set(toolbar, button)
      row.append(button)
    }
  }
  function close() {
    observer.disconnect()
    if (frame != null) cancelAnimationFrame(frame)
    frame = undefined
    for (const button of buttons.values()) button.remove()
    buttons.clear()
  }
  return {
    close,
    update(data) {
      if (!data.steps.length || label !== data.label) close()
      if (!data.steps.length) return
      steps = new Set(data.steps)
      label = data.label
      observer.observe(document.getElementById('root'), { childList: true, subtree: true })
      frame ??= requestAnimationFrame(render)
    },
  }
}
