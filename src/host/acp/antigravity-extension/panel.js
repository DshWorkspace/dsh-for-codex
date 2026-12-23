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

// agy 1.6.1 的图片查看器按这些扩展名识别图片。保留原生查看器及选区反馈。
const imageFile = /\.(?:png|jpe?g|svg|gif|webp|ico)$/i

// 只接管聊天新开的本地文件。面板内的导航、审阅和自定义视图继续使用原生标签页。
function chatFile({ content, options, overrideTabId }) {
  if (overrideTabId || options?.background || (options?.source && options.source !== 'step_handler')) return
  if (content.type !== 'fileView' && content.type !== 'artifactView') return
  const view = content[content.type]
  if (!view || view.showDiff || view.diffSource) return
  const uri = view.fileUri ?? view.artifact?.sourceUri
  if (typeof uri !== 'string' || !/^file:\//i.test(uri)) return
  try {
    const url = new URL(uri)
    if (url.hostname || url.search) return
    const path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '')
    if (imageFile.test(path) || /^[/\\]{2}|\0/.test(path)) return
    // agy 把行列范围编码为 #L起始行:列-结束行:列。DSH 只需要起始行。
    const match = /^#L([1-9]\d*)(?::\d+)?(?:-L?\d+(?::\d+)?)?$/.exec(decodeURIComponent(url.hash))
    return { path, line: match ? Number(match[1]) : undefined, id: view.cascadeId }
  } catch {
    return
  }
}

/**
 * agy 1.6.1 缺少编辑器回调时，才会在解析链接后询问 auxTabInterceptor 是否接管标签页。
 * 按当前 React 树绑定，布局切换时沿用新配置，解绑时只撤销自己的改动。
 */
export function bindFilePanel(active, openFile) {
  const changed = new Map()
  const interceptors = new Map()
  const enabledReviews = new Set()
  const life = new AbortController()

  function interceptFiles(features) {
    const cache = features.getCache
    if (!openFile || interceptors.has(cache)) return
    // 首次打开前缓存可能还没有该项，先由 agy 按当前布局计算，保留官方的后台任务处理。
    const original = features.get?.('auxTabInterceptor')
    if (typeof original?.onAuxTabOpen !== 'function') return
    function onAuxTabOpen(request) {
      if (original.onAuxTabOpen(request)) return true
      const target = chatFile(request)
      if (!target || !active(target.id)) return false
      openFile(target.path, target.line)
      return true
    }
    const installed = { ...original, onAuxTabOpen }
    cache.set('auxTabInterceptor', installed)
    interceptors.set(cache, { original, installed })
  }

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
    for (const features of panelFeatures(event.target)) {
      useBuiltInPanel(features.getCache)
      interceptFiles(features)
    }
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
    for (const [cache, { original, installed }] of interceptors) {
      if (cache.get('auxTabInterceptor') === installed) cache.set('auxTabInterceptor', original)
    }
    interceptors.clear()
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
