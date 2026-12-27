import { allowsDirectInput } from './subagents.js'
import { replaceMethod } from './replace-method.js'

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
  // 输入框可能先于原生队列或历史清空，交接期间不能再次展示或发送旧预测。
  if (sessionState.pendingSubmissions?.length) return false
  if (planActive || sessionState.planChanging || goalActive) return false
  if (queuedCount > 0 || pendingInteractions > 0) return false
  if (modelSelection?.provider && modelSelection.provider !== 'openai') return false
  if (inputState && !isInputStateEmpty(inputState)) return false
  return true
}

/**
 * 管理单条 Codex 会话预测在浏览器侧的展示与清除（生成与后台采样完全由 Host 端驱动并通过 SSE 推送）。
 * 切走、刷新、会话卸载为 notLoaded、输入后删空均只隐藏而不清除；
 * 仅在 Esc 忽略、新轮次开始或会话归档/移除/压缩时清除并通知 Host。
 */
export function createSessionPredictionTracker({
  onChange,
  initialCached = null,
  onCacheChange,
  canDisplay = canDisplayPrediction,
}) {
  let cached = initialCached?.text && initialCached?.turnId ? { text: initialCached.text, turnId: initialCached.turnId } : null
  let visible = null
  let lastContext = null
  let dismissedTurnId
  let disposed = false

  function publish(next) {
    if (visible?.text === next?.text && visible?.turnId === next?.turnId) return
    visible = next
    onChange(next)
  }

  function setCached(next, notifyHost = false) {
    const previousTurnId = cached?.turnId
    if (cached?.text === next?.text && cached?.turnId === next?.turnId) return
    cached = next
    onCacheChange?.(next, next === null && notifyHost ? previousTurnId : undefined)
  }

  function shouldInvalidateCache(sessionState) {
    if (!sessionState) return false
    if (sessionState.archived || sessionState.removed || sessionState.subagent || sessionState.localDraft) return true
    if (!allowsDirectInput(sessionState)) return true
    if (sessionState.live?.hasCompaction) return true
    return false
  }

  function applyCache(entry, { fromSse = false } = {}) {
    if (disposed) return
    if (entry === undefined) return
    if (entry === null) {
      if (fromSse && cached) {
        setCached(null, false)
        publish(null)
      }
      return
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    const turnId = typeof entry.turnId === 'string' ? entry.turnId.trim() : ''
    if (!text || !turnId) return
    if (dismissedTurnId === turnId) return

    const latest = lastContext?.readLatest?.() ?? lastContext
    if (latest?.sessionState) {
      if (shouldInvalidateCache(latest.sessionState) || latest.sessionState.running) return
      const currentTurnId = latest.sessionState.live?.lastTurnId
      if (currentTurnId && currentTurnId !== turnId) return
    }
    setCached({ text, turnId }, false)
    if (latest && canDisplay(latest)) publish(cached)
    else publish(null)
  }

  function evaluate(context) {
    if (disposed) return
    lastContext = context
    const { sessionState } = context
    if (!sessionState) {
      publish(null)
      return
    }

    if (shouldInvalidateCache(sessionState)) {
      setCached(null, true)
      publish(null)
      return
    }

    if (sessionState.running && sessionState.live?.activeTurnId) {
      dismissedTurnId = undefined
      setCached(null, true)
      publish(null)
      return
    }

    const turnId = sessionState.live?.lastTurnId
    if (cached && turnId && cached.turnId !== turnId) {
      setCached(null, false)
      publish(null)
    }
    if (dismissedTurnId && turnId && dismissedTurnId !== turnId) {
      dismissedTurnId = undefined
    }

    if (cached && (!turnId || cached.turnId === turnId) && canDisplay(context)) {
      publish(cached)
    } else {
      publish(null)
    }
  }

  return {
    evaluate,
    setPrediction(entry) { applyCache(entry, { fromSse: true }) },
    hydrateCached(entry) { applyCache(entry, { fromSse: false }) },
    dismiss() {
      dismissedTurnId = cached?.turnId
      setCached(null, true)
      publish(null)
    },
    getActive: () => visible,
    getCached: () => cached,
    dispose() {
      disposed = true
      publish(null)
    },
  }
}

// DSH 在原生组合结束后仍可能等待 Lexical 提交最后一次编辑。
function isComposerComposing(editor, root) {
  return root.hasAttribute('data-composer-composing') || editor.isComposing()
}

/**
 * 仅在预测占位实际挂载期间接管空草稿发送。DSH RC2 会禁用空框按钮，
 * 但快捷键经输入法、菜单和发送锁仲裁后仍会调用同一会话的 submit。
 */
export function bindPredictionSubmit(element, input, sendLabel, accept) {
  const card = element.closest('[data-composer-card]')
  const button = Array.from(card?.querySelectorAll('button[aria-busy="false"]') ?? [])
    .find(item => item.getAttribute('aria-label') === sendLabel)
  if (!button?.disabled) return

  let mounted = true
  const submit = input.submit
  function send(mode, source) {
    if (!mounted || button.disabled || !card.contains(button)) return
    const root = input.editor.getRootElement()
    if (!card.contains(root) || isComposerComposing(input.editor, root)) return
    if (!isInputStateEmpty(input.state.getSnapshot()) || !accept()) return
    submit.call(input, mode, source)
  }

  const restore = replaceMethod(input, 'submit', (mode, source, ...args) => {
    if (source !== 'enter' || !isInputStateEmpty(input.state.getSnapshot())) {
      return submit.call(input, mode, source, ...args)
    }
    // Enter 在 Lexical 更新内部触发。等本次更新退出后，setDraft 才能同步提交完整文本。
    queueMicrotask(() => send(mode, source))
  })
  const click = event => {
    event.stopPropagation()
    // 预测仅在空闲会话显示，原生按钮此时使用 queue。
    send('queue', 'click')
  }
  button.disabled = false
  button.addEventListener('click', click)
  return () => {
    mounted = false
    restore()
    button.removeEventListener('click', click)
    button.disabled = true
  }
}

/** 为编辑器根节点绑定桌面端 Tab / 移动端 Space 接受和 Esc 忽略，不干扰补全菜单与输入法组合。 */
export function bindPredictionKeyboard({ editor, getPrediction, isInputEmpty, accept, dismiss, mobile = isMobilePredictionDevice() }) {
  if (!editor?.registerRootListener) return () => {}
  let root = null
  let modifiedSpace = false

  function availablePrediction(event) {
    if (event.defaultPrevented || event.isComposing || isComposerComposing(editor, root)) return null
    const prediction = getPrediction()
    return prediction?.text && isInputEmpty() ? prediction : null
  }

  function onKeyDown(event) {
    const space = event.key === ' ' || event.code === 'Space'
    // 外接键盘的 Shift+Space 也会产生不带修饰键信息的 insertText。
    const modified = event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
    modifiedSpace = space && modified
    const shortcut = mobile ? space : event.key === 'Tab'
    if (modified || (!shortcut && event.key !== 'Escape')) return
    const prediction = availablePrediction(event)
    if (!prediction) return
    event.preventDefault()
    if (event.key === 'Escape') dismiss()
    else accept(prediction.text)
  }

  function resetSpace() {
    modifiedSpace = false
  }

  function onBeforeInput(event) {
    if (modifiedSpace || event.inputType !== 'insertText' || event.data !== ' ') return
    const prediction = availablePrediction(event)
    if (!prediction) return
    // 软键盘可能只发 beforeinput。Lexical 会在冒泡时自行写入空格，
    // 仅取消浏览器默认动作无法阻止它再次修改刚填入的草稿。
    event.preventDefault()
    event.stopImmediatePropagation()
    accept(prediction.text)
  }

  function detach(target) {
    if (!target) return
    target.removeEventListener('keydown', onKeyDown)
    if (!mobile) return
    resetSpace()
    target.removeEventListener('keyup', resetSpace)
    target.removeEventListener('blur', resetSpace)
    target.removeEventListener('beforeinput', onBeforeInput, true)
  }

  function attach(target) {
    if (!target) return
    target.addEventListener('keydown', onKeyDown)
    if (!mobile) return
    target.addEventListener('keyup', resetSpace)
    target.addEventListener('blur', resetSpace)
    target.addEventListener('beforeinput', onBeforeInput, true)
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
