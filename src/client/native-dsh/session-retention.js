import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { EMPTY_RETAIN_INFO, heldFacets, shiftRetention } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/facets.ts'
import { waitForRead } from '../../shared/wait-for-read.js'

/** 同一会话重新打开后，原有的 DSH 订阅者仍观察同一个计数源。 */
export function retentionFor(retention, id) {
  if (!retention.has(id)) retention.set(id, createSnapshotStore(EMPTY_RETAIN_INFO))
  return retention.get(id)
}

/** 复用 DSH 的来源、视图和连接计数。每个引用只取消自己的等待，共享的首帧由来源负责。 */
export function retainSession(observer, binding, opening, { source, facets, signal }, onRelease) {
  const use = { source, facets: heldFacets(facets), connected: Boolean(opening) }
  const waiter = new AbortController()
  function release() {
    if (waiter.signal.aborted) return
    signal?.removeEventListener('abort', release)
    waiter.abort(signal?.reason)
    observer.set(shiftRetention(observer.getSnapshot(), use, -1))
    onRelease(observer.getSnapshot())
  }

  observer.set(shiftRetention(observer.getSnapshot(), use, 1))
  signal?.addEventListener('abort', release, { once: true })
  if (signal?.aborted) release()
  const ready = waitForRead(opening, waiter.signal).then(() => {
    waiter.signal.throwIfAborted()
    return binding
  })
  void ready.catch(() => {})
  return { sessionId: binding.sessionId, binding, ready, release, [Symbol.dispose]: release }
}
