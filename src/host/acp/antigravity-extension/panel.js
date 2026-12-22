/**
 * agy 1.6.1 的文件导航和本轮审阅优先调用宿主，只有缺少回调时才打开内置侧栏。
 * 在官方事件处理前从当前 React 树取得导航对象，保留原生链接解析、权限和标签页行为。
 */
export function bindFilePanel(active) {
  const changed = new Map()
  const enabledReviews = new Set()
  const life = new AbortController()

  function useBuiltInPanel(provider) {
    const cache = provider?.memoizedProps?.value?.getCache
    const navigation = cache instanceof Map && cache.get('windowNavigationFeature')
    if (!navigation?.delegatesToHost) return
    // 变更卡片的 Review 和文件行都优先调用 addAgentEdit。扩展布局还会拒绝打开
    // reviewChanges 标签页，必须同时恢复该页，才能由 agy 自己显示本轮和定位文件。
    const review = cache.get('reviewTab')
    if (review?.isEnabled === false && Reflect.set(review, 'isEnabled', true)) enabledReviews.add(review)
    if (changed.has(navigation)) return
    const saved = {}
    for (const name of ['openFile', 'openArtifact', 'addAgentEdit']) {
      const callback = navigation[name]
      if (typeof callback === 'function' && Reflect.deleteProperty(navigation, name)) saved[name] = callback
    }
    changed.set(navigation, saved)
  }

  function prepare(event) {
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return
    if (!active()) return
    const node = event.target
    const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))
    if (!key) return
    // DOM 节点可以保留上次提交的 Fiber，切换会话或重新布局后新值在另一棵树上。
    for (let fiber = node[key]; fiber; fiber = fiber.return) {
      useBuiltInPanel(fiber)
      useBuiltInPanel(fiber.alternate)
    }
  }
  const options = { capture: true, signal: life.signal }
  document.addEventListener('click', prepare, options)
  document.addEventListener('keydown', prepare, options)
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
