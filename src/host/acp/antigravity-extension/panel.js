// DOM 节点可以保留上次提交的 Fiber，切换会话或重新布局后新值在另一棵树上。
function* panelFeatures(node) {
  const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))
  if (!key) return
  for (let fiber = node[key]; fiber; fiber = fiber.return) {
    for (const provider of [fiber, fiber.alternate]) {
      const features = provider?.memoizedProps?.value
      const cache = features?.getCache
      if (cache instanceof Map && cache.get('windowNavigationFeature')?.delegatesToHost) yield features
    }
  }
}

function enableTab(tab) {
  return tab?.isEnabled === false && Reflect.set(tab, 'isEnabled', true)
}

function extensionRule(rules) {
  return rules?.find(rule => rule.runtimeGating?.host?.some(host => host.Value === 'extension'))
}

// iframe 从隐藏变为可见、宽度跨过布局断点时，agy 会重新计算功能并换掉 getCache。
// 各次计算共用本页的布局定义。只移除扩展布局关闭的字段，保留其余规则和原生默认值。
function restorePanelLayout({ config, skin, getCache }) {
  if (getCache.get('auxPaneComponent')?.overviewPanelMode !== null) return
  const pane = extensionRule(config?.auxPaneComponent?.important)?.feature
  if (pane?.overviewPanelMode !== null || !Reflect.deleteProperty(pane, 'overviewPanelMode')) return
  getCache.delete('auxPaneComponent')
  for (const name of ['reviewTab', 'openFileFeature']) {
    const tab = extensionRule(config[name]?.applyFirst)?.feature
    if (tab?.isEnabled === false && Reflect.deleteProperty(tab, 'isEnabled')) getCache.delete(name)
  }
  // Terminal 在官方皮肤中由整条 null 覆盖关闭。沿用该皮肤提供的终端，不接入宿主终端。
  const terminal = skin?.terminalFeature
  const rule = extensionRule(terminal?.important)
  if (terminal?.feature?.terminalCapabilities && rule?.feature === null && Reflect.deleteProperty(rule, 'feature')) {
    getCache.delete('terminalFeature')
  }
}

/**
 * agy 1.6.1 的扩展布局在首次渲染会话时跳过整个 Overview Provider。
 * 根视图先于会话挂载，此时恢复本页的内置布局。等到会话通道绑定就太晚了。
 */
export function restoreOverview() {
  const root = document.getElementById('root')
  if (!root) return
  const observer = new MutationObserver(prepare)
  function prepare() {
    if (!root.firstElementChild) return
    for (const features of panelFeatures(root.firstElementChild)) {
      observer.disconnect()
      restorePanelLayout(features)
      return
    }
  }
  observer.observe(root, { childList: true })
  prepare()
}

/**
 * agy 1.6.1 的文件导航和本轮审阅优先调用宿主，只有缺少回调时才打开内置侧栏。
 * 在官方事件处理前从当前 React 树取得导航对象，保留原生链接解析、权限和标签页行为。
 */
export function bindFilePanel(active) {
  const changed = new Map()
  const enabledReviews = new Set()
  const life = new AbortController()

  function useBuiltInPanel(cache) {
    const navigation = cache.get('windowNavigationFeature')
    // 变更卡片的 Review 和文件行都优先调用 addAgentEdit。扩展布局还会拒绝打开
    // reviewChanges 标签页，必须同时恢复该页，才能由 agy 自己显示本轮和定位文件。
    const review = cache.get('reviewTab')
    if (enableTab(review)) enabledReviews.add(review)
    if (changed.has(navigation)) return
    const saved = {}
    for (const name of ['openFile', 'openArtifact', 'addAgentEdit']) {
      const callback = navigation[name]
      if (typeof callback === 'function' && Reflect.deleteProperty(navigation, name)) saved[name] = callback
    }
    changed.set(navigation, saved)
  }

  function prepare(event) {
    if (!active()) return
    for (const features of panelFeatures(event.target)) useBuiltInPanel(features.getCache)
  }
  function keydown(event) {
    if (event.key === 'Enter' || event.key === ' ') return prepare(event)
    // 扩展布局把快捷键交给编辑器。仅在当前页有原生按钮时处理 Overview。
    if (event.key !== 'o' || !event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey
      || event.repeat || event.isComposing || event.defaultPrevented || !active()) return
    const toggle = document.querySelector('[data-testid="toggle-overview-panel"]')
    if (!toggle) return
    event.preventDefault()
    toggle.click()
  }
  const options = { capture: true, signal: life.signal }
  document.addEventListener('click', prepare, options)
  document.addEventListener('keydown', keydown, options)
  return () => {
    life.abort()
    for (const [navigation, saved] of changed) {
      for (const [name, callback] of Object.entries(saved)) {
        if (!(name in navigation)) Reflect.set(navigation, name, callback)
      }
    }
    changed.clear()
    for (const review of enabledReviews) {
      if (review.isEnabled === true) Reflect.set(review, 'isEnabled', false)
    }
    enabledReviews.clear()
  }
}
