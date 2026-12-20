import { codexDisplaySessionId, codexNativeSessionId } from './codex-session-id.js'

/** 沿用 DSH 的状态源，Codex 会话的未读以原生回执为准。 */
export function installUnreadStatus(status, catalog, aggregate = false,
  owns = id => !aggregate || codexNativeSessionId(id) !== undefined) {
  // 当前 DSH 把同一对象给侧栏和搜索，根 Hook 不允许同名注册。
  const { getSnapshot, subscribe } = status
  let previousStatus
  let previousUnread
  let snapshot
  status.getSnapshot = () => {
    const base = getSnapshot()
    const { unreadIds } = catalog.getSnapshot()
    if (previousStatus === base && previousUnread === unreadIds) return snapshot
    previousStatus = base
    previousUnread = unreadIds
    const unread = new Set(aggregate ? unreadIds.map(codexDisplaySessionId) : unreadIds)
    snapshot = new Map()
    for (const [id, value] of base) {
      if (!owns(id)) {
        snapshot.set(id, value)
        continue
      }
      const completionUnread = unread.delete(id)
      snapshot.set(id, completionUnread === value.completionUnread ? value : { ...value, completionUnread })
    }
    for (const id of unread) snapshot.set(id, { completionUnread: true })
    return snapshot
  }
  status.subscribe = listener => {
    const releaseStatus = subscribe(listener)
    const releaseCatalog = catalog.subscribe(listener)
    return () => {
      releaseCatalog()
      releaseStatus()
    }
  }
  return () => Object.assign(status, { getSnapshot, subscribe })
}

/** 标题栏保留初次连接、历史和异常结果，实时同步中断由输入区提示。 */
export function describeLiveStatus({ mode = 'history', reconnecting, status, lastTurnStatus } = {}) {
  const turnOutcome = lastTurnStatus === 'failed' ? lastTurnStatus : undefined
  if (mode !== 'live') return { mode: reconnecting || mode === 'disconnected' ? undefined : mode, activity: turnOutcome }
  if (status?.type === 'systemError') return { activity: 'systemError' }
  return { mode: undefined, activity: status?.type === 'active' ? undefined : turnOutcome }
}

function codexPending(threads, aggregate) {
  const pending = new Map()
  for (const { id, status } of threads) {
    if (status?.type !== 'active') continue
    // 沿用 DSH 问答优先于审批的顺序。Codex 全局状态只提供类型，不提供可回复的请求。
    const displayId = aggregate ? codexDisplaySessionId(id) : id
    if (status.activeFlags?.includes('waitingOnUserInput')) pending.set(displayId, 'question')
    else if (status.activeFlags?.includes('waitingOnApproval')) pending.set(displayId, 'approval')
  }
  return pending
}

/** 外部来源保留实际请求。这里只发布等待标记，释放时不替用户作答。 */
export function publishPendingStatus(catalog, publish, aggregate = false) {
  const published = new Map()
  let sequence = 0

  function sync() {
    const snapshot = catalog.getSnapshot()
    const pending = snapshot.pendingInteractions ?? codexPending(snapshot.threads, aggregate)
    for (const [id, { kind, remove }] of published) {
      if (pending.get(id) === kind) continue
      remove()
      published.delete(id)
    }
    for (const [sessionId, kind] of pending) {
      if (published.has(sessionId)) continue
      const remove = publish({ sessionId, kind, key: `external-status:${sessionId}:${++sequence}` }, async () => {})
      published.set(sessionId, { kind, remove })
    }
  }

  const unsubscribe = catalog.subscribe(sync)
  sync()
  return () => {
    unsubscribe()
    for (const { remove } of published.values()) remove()
  }
}
