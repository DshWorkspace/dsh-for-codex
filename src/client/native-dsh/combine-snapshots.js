/** 仅在有订阅者时监听来源，按输入快照的身份复用投影。 */
export function combineSnapshots(stores, project) {
  let previous
  let snapshot
  const listeners = new Set()
  let stops
  const combined = {
    getSnapshot() {
      const next = stores.map(store => store.getSnapshot())
      if (!previous || next.some((value, index) => value !== previous[index])) {
        snapshot = project(next, snapshot)
        previous = next
      }
      return snapshot
    },
    subscribe(listener) {
      // 同一快照可以有多个消费者。每个来源只需要一份变化监听。
      const notify = () => listener()
      listeners.add(notify)
      if (!stops) {
        let current = combined.getSnapshot()
        stops = stores.map(store => store.subscribe(() => {
          const next = combined.getSnapshot()
          if (next === current) return
          current = next
          for (const update of [...listeners]) update()
        }))
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size) return
        for (const stop of stops) stop()
        stops = undefined
      }
    },
  }
  return combined
}
