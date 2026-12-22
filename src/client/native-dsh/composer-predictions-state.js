import { allowsDirectInput } from './subagents.js'

/** 结合设备特征与粗指针媒体查询判断移动端，决定展示和监听 Space 还是 Tab。 */
export function isMobilePredictionDevice(win = globalThis.window, nav = globalThis.navigator) {
  const userAgent = nav?.userAgent ?? ''
  const platform = nav?.platform ?? ''
  const maxTouchPoints = nav?.maxTouchPoints ?? 0
  if (/Android|iPhone|iPad|iPod/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)) return true
  return Boolean(win?.matchMedia?.('(pointer: coarse)')?.matches)
}

/** 与 DSH 原生 InputState 契约对齐：空闲编辑态 phase 为 'plain'，文本在 draft，附件在 attachmentIds。 */
export function isInputStateEmpty(inputState) {
  if (!inputState) return false
  return inputState.phase === 'plain' && !inputState.draft && !(inputState.attachmentIds?.length > 0)
}

/** 仅允许已加载、空闲、未压缩且无待办交互的 Codex 持久主会话展示或触发实时预测。 */
export function isPredictionEligible({
  enabled, sessionState, planActive, queuedCount, pendingInteractions, modelSelection, inputState, goalActive,
}) {
  if (!enabled || !sessionState) return false
  if (sessionState.localDraft || sessionState.archived || sessionState.removed || sessionState.subagent) return false
  if (!allowsDirectInput(sessionState)) return false
  if (sessionState.openState !== 'open' || sessionState.live?.mode !== 'live') return false
  if (sessionState.running || sessionState.live?.status?.type !== 'idle') return false
  if (sessionState.live?.hasCompaction) return false
  if (planActive || sessionState.planChanging || goalActive) return false
  if (queuedCount > 0 || pendingInteractions > 0) return false
  if (modelSelection?.provider && modelSelection.provider !== 'openai') return false
  if (inputState && !isInputStateEmpty(inputState)) return false
  return true
}

/**
 * 跟踪单条 Codex 会话的实时轮次完成并管理预测生命周期。
 * 打开历史会话、冷会话或重连补齐只记录基线轮次，绝不触发预测。
 */
export function createSessionPredictionTracker({
  threadId,
  requestPrediction,
  onChange,
  isEligible = isPredictionEligible,
}) {
  let seenOpen = false
  let baselineTurnId
  let sawRunning = false
  let requestedTurnId
  let active = null
  let inFlight = null
  let disposed = false

  function publish(next) {
    if (active?.text === next?.text && active?.turnId === next?.turnId) return
    active = next
    onChange(next)
  }

  function cancelInFlight() {
    if (!inFlight) return
    const current = inFlight
    inFlight = null
    current.controller.abort()
  }

  function clear() {
    cancelInFlight()
    publish(null)
  }

  function evaluate(context) {
    if (disposed) return
    const { sessionState } = context
    if (!sessionState) {
      clear()
      return
    }

    if (!seenOpen && sessionState.openState === 'open') {
      seenOpen = true
      if (sessionState.running && sessionState.live?.activeTurnId) {
        sawRunning = true
        clear()
        return
      }
      baselineTurnId = sessionState.live?.lastTurnId
      return
    }

    if (sessionState.running && sessionState.live?.activeTurnId) {
      sawRunning = true
      clear()
      return
    }

    const turnId = sessionState.live?.lastTurnId
    const eligible = isEligible(context)
    if (!eligible || (active && active.turnId !== turnId) || (inFlight && inFlight.turnId !== turnId)) {
      clear()
    }
    if (!eligible || !seenOpen) return
    if (sessionState.live?.lastTurnStatus !== 'completed' || !sessionState.live?.lastTurnHasAssistant) return
    if (!turnId || turnId === baselineTurnId || turnId === requestedTurnId) return
    if (!sawRunning && baselineTurnId === turnId) return

    requestedTurnId = turnId
    sawRunning = false
    cancelInFlight()
    const controller = new AbortController()
    inFlight = { turnId, controller }
    void Promise.resolve(requestPrediction({ threadId, expectedTurnId: turnId }, controller.signal))
      .then(result => {
        if (disposed || controller.signal.aborted || inFlight?.controller !== controller) return
        inFlight = null
        const text = typeof result?.suggestion === 'string' && result.suggestion.trim() ? result.suggestion.trim() : null
        if (!text) return
        // 返回时再次核对最新快照，防止用户在等待期间开始输入、切换模式或启动新轮次。
        const latest = context.readLatest?.() ?? context
        if (!isEligible(latest) || latest.sessionState?.live?.lastTurnId !== turnId) return
        publish({ text, turnId })
      })
      .catch(() => {
        if (inFlight?.controller === controller) inFlight = null
      })
  }

  return {
    evaluate,
    dismiss: clear,
    getActive: () => active,
    dispose() {
      disposed = true
      clear()
    },
  }
}

/** 为编辑器根节点绑定桌面端 Tab / 移动端 Space 接受和 Esc 忽略，不干扰补全菜单与输入法组合。 */
export function bindPredictionKeyboard({ editor, getPrediction, isInputEmpty, accept, dismiss, mobile = isMobilePredictionDevice() }) {
  if (!editor?.registerRootListener) return () => {}
  let root = null

  function canConsume(event) {
    if (event.defaultPrevented || event.isComposing) return false
    const prediction = getPrediction()
    if (!prediction?.text) return false
    return isInputEmpty()
  }

  function onKeyDown(event) {
    if (!canConsume(event)) return
    const unmodified = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
    if (!unmodified) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
      return
    }
    if (!mobile && event.key === 'Tab') {
      event.preventDefault()
      const prediction = getPrediction()
      if (prediction?.text) accept(prediction.text)
      return
    }
    if (mobile && (event.key === ' ' || event.code === 'Space')) {
      event.preventDefault()
      const prediction = getPrediction()
      if (prediction?.text) accept(prediction.text)
    }
  }

  function onBeforeInput(event) {
    if (!mobile || !canConsume(event)) return
    if (event.inputType === 'insertText' && event.data === ' ') {
      event.preventDefault()
      const prediction = getPrediction()
      if (prediction?.text) accept(prediction.text)
    }
  }

  function detach(target) {
    if (!target) return
    target.removeEventListener('keydown', onKeyDown)
    target.removeEventListener('beforeinput', onBeforeInput)
  }

  function attach(target) {
    if (!target) return
    target.addEventListener('keydown', onKeyDown)
    target.addEventListener('beforeinput', onBeforeInput)
  }

  const unregister = editor.registerRootListener((nextRoot, prevRoot) => {
    detach(prevRoot)
    root = nextRoot
    attach(nextRoot)
  })
  return () => {
    unregister()
    detach(root)
    root = null
  }
}
