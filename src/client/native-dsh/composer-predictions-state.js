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

/** 判断会话当前是否允许展示已缓存的预测（不要求实时连接仍为 idle，允许后台卸载和历史态复用）。 */
export function canDisplayPrediction({
  enabled, sessionState, planActive, queuedCount, pendingInteractions, modelSelection, inputState, goalActive,
}) {
  if (!enabled || !sessionState) return false
  if (sessionState.localDraft || sessionState.archived || sessionState.removed || sessionState.subagent) return false
  if (!allowsDirectInput(sessionState)) return false
  if (sessionState.openState !== 'open') return false
  if (sessionState.running || sessionState.live?.hasCompaction) return false
  if (planActive || sessionState.planChanging || goalActive) return false
  if (queuedCount > 0 || pendingInteractions > 0) return false
  if (modelSelection?.provider && modelSelection.provider !== 'openai') return false
  if (inputState && !isInputStateEmpty(inputState)) return false
  return true
}

/** 仅允许已加载、空闲、未压缩且无待办交互的 Codex 持久主会话发起实时预测请求。 */
export function isPredictionEligible(context) {
  if (!canDisplayPrediction(context)) return false
  const { sessionState } = context
  return sessionState.live?.mode === 'live' && sessionState.live?.status?.type === 'idle'
}

/**
 * 跟踪单条 Codex 会话的实时轮次完成并管理预测生命周期。
 * 已获得的预测会通过可选缓存（内存 + Host 持久化）保留：切走、刷新、会话后台卸载、输入后删空都只隐藏而不丢失；
 * 仅在用户接受、Esc 忽略、新轮次开始、或会话归档/移除/压缩时真正清除。
 */
export function createSessionPredictionTracker({
  threadId,
  requestPrediction,
  onChange,
  initialCached = null,
  onCacheChange,
  isEligible = isPredictionEligible,
  canDisplay = canDisplayPrediction,
}) {
  let seenOpen = false
  let baselineTurnId
  let sawRunning = false
  let dismissedManually = false
  let requestedTurnId = initialCached?.turnId
  let cached = initialCached?.text && initialCached?.turnId ? { text: initialCached.text, turnId: initialCached.turnId } : null
  let visible = null
  let inFlight = null
  let lastContext = null
  let disposed = false

  function publish(next) {
    if (visible?.text === next?.text && visible?.turnId === next?.turnId) return
    visible = next
    onChange(next)
  }

  function setCached(next) {
    const previousTurnId = cached?.turnId
    if (cached?.text === next?.text && cached?.turnId === next?.turnId) return
    cached = next
    onCacheChange?.(next, next === null ? previousTurnId : undefined)
  }

  function cancelInFlight() {
    if (!inFlight) return
    const current = inFlight
    inFlight = null
    current.controller.abort()
  }

  function hide() {
    publish(null)
  }

  function clearAll() {
    cancelInFlight()
    setCached(null)
    publish(null)
  }

  function shouldInvalidateCache(sessionState) {
    if (!sessionState) return false
    if (sessionState.archived || sessionState.removed || sessionState.subagent || sessionState.localDraft) return true
    if (!allowsDirectInput(sessionState)) return true
    if (sessionState.live?.hasCompaction) return true
    return false
  }

  function hydrateCached(entry) {
    if (disposed || !entry?.text || !entry?.turnId) return
    if (cached || inFlight || sawRunning || dismissedManually) return
    const next = { text: entry.text.trim(), turnId: entry.turnId }
    if (!next.text) return
    if (!seenOpen) {
      cached = next
      requestedTurnId = next.turnId
      return
    }
    const latest = lastContext?.readLatest?.() ?? lastContext
    const currentTurnId = latest?.sessionState?.live?.lastTurnId
    if (!latest || shouldInvalidateCache(latest.sessionState) || latest.sessionState?.running) return
    if (currentTurnId && currentTurnId !== next.turnId) return
    cached = next
    requestedTurnId = next.turnId
    onCacheChange?.(next)
    if (canDisplay(latest)) publish(next)
  }

  function evaluate(context) {
    if (disposed) return
    lastContext = context
    const { sessionState } = context
    if (!sessionState) {
      cancelInFlight()
      hide()
      return
    }

    if (shouldInvalidateCache(sessionState)) {
      clearAll()
      return
    }

    if (!seenOpen && sessionState.openState === 'open') {
      seenOpen = true
      if (sessionState.running && sessionState.live?.activeTurnId) {
        sawRunning = true
        clearAll()
        return
      }
      baselineTurnId = sessionState.live?.lastTurnId
      if (cached && baselineTurnId && cached.turnId !== baselineTurnId) {
        setCached(null)
      }
      if (cached && cached.turnId === baselineTurnId && canDisplay(context)) {
        publish(cached)
      } else {
        hide()
      }
      return
    }

    if (sessionState.running && sessionState.live?.activeTurnId) {
      sawRunning = true
      dismissedManually = false
      clearAll()
      return
    }

    const turnId = sessionState.live?.lastTurnId
    if (cached && turnId && cached.turnId !== turnId) {
      setCached(null)
    }
    if (inFlight && inFlight.turnId !== turnId) {
      cancelInFlight()
    }

    // 已有当前轮次的持久化预测：仅按展示条件显示或暂时隐藏，绝不因为变冷或输入后删空而丢弃。
    if (cached && cached.turnId === turnId) {
      if (canDisplay(context)) publish(cached)
      else hide()
      return
    }

    // 请求已在途时允许后台卸载为 notLoaded 而不中止，仍按展示条件决定是否取消。
    if (inFlight && inFlight.turnId === turnId) {
      if (!canDisplay(context)) {
        cancelInFlight()
        hide()
      }
      return
    }

    const eligible = isEligible(context)
    if (!eligible) {
      cancelInFlight()
      hide()
      return
    }
    if (!seenOpen) return
    if (sessionState.live?.lastTurnStatus !== 'completed' || !sessionState.live?.lastTurnHasAssistant) return
    if (!turnId || turnId === baselineTurnId || turnId === requestedTurnId) return
    if (!sawRunning && baselineTurnId === turnId) return

    requestedTurnId = turnId
    sawRunning = false
    dismissedManually = false
    cancelInFlight()
    const controller = new AbortController()
    inFlight = { turnId, controller }
    void Promise.resolve(requestPrediction({ threadId, expectedTurnId: turnId }, controller.signal))
      .then(result => {
        if (disposed || controller.signal.aborted || inFlight?.controller !== controller) return
        inFlight = null
        const text = typeof result?.suggestion === 'string' && result.suggestion.trim() ? result.suggestion.trim() : null
        if (!text) return
        // 先核对轮次未过期并写入缓存；即便用户在等待结束时恰好正在输入，删空后仍可立即复用。
        const latest = context.readLatest?.() ?? context
        if (shouldInvalidateCache(latest.sessionState) || latest.sessionState?.running || latest.sessionState?.live?.lastTurnId !== turnId) return
        const next = { text, turnId }
        setCached(next)
        if (canDisplay(latest)) publish(next)
      })
      .catch(() => {
        if (inFlight?.controller === controller) inFlight = null
      })
  }

  return {
    evaluate,
    hydrateCached,
    dismiss() {
      dismissedManually = true
      clearAll()
    },
    getActive: () => visible,
    getCached: () => cached,
    dispose() {
      disposed = true
      cancelInFlight()
      publish(null)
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
