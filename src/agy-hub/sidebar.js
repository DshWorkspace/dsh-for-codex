// 仅用于补入缺少的本地记录。字段对应 agy 1.6.1 的 CascadeTrajectorySummary。
// 未加载的会话没有可操作的工具或正文，真实轨迹和交互由官方页面在用户打开时加载。
function timestamp(ms) {
  if (ms != null) return { $typeName: 'google.protobuf.Timestamp', seconds: BigInt(Math.floor(ms / 1000)), nanos: ms % 1000 * 1e6 }
}

function milliseconds(time) {
  return time ? Number(time.seconds) * 1000 + Math.floor(time.nanos / 1e6) : 0
}

function summary(row) {
  const workspaces = row.workspaces.map(workspaceFolderAbsoluteUri => ({
    $typeName: 'exa.cortex_pb.CortexWorkspaceMetadata', workspaceFolderAbsoluteUri,
  }))
  return {
    $typeName: 'exa.jetski_cortex_pb.CascadeTrajectorySummary', trajectoryId: '', trajectoryType: row.type,
    source: row.source, summary: row.title ?? '', stepCount: row.steps, status: row.running ? 2 : 1,
    waitingSteps: [], notFullyIdle: row.running, codeReviewIds: [], workspaces,
    lastModifiedTime: timestamp(row.modified), createdTime: timestamp(row.created), lastUserInputTime: timestamp(row.lastInput),
    annotations: {
      $typeName: 'exa.jetski_cortex_pb.ConversationAnnotations', title: row.preview ? '' : row.title ?? '', tags: [], cls: [],
      sideQuestionCascadeIds: [], sideQuestionTitles: [], pinned: row.pinned, markedAsUnread: row.unread,
      lastUserViewTime: timestamp(row.viewed), conversationGroupId: row.group,
    },
    trajectoryMetadata: {
      $typeName: 'exa.cortex_pb.CortexTrajectoryMetadata', projectId: row.project, environmentId: row.environment,
      workspaces, workspaceUris: row.workspaces, parentConversationId: '', nestingDepth: 0,
    },
  }
}

// 对官方已有条目只更新可核对的字段。保留原对象中的批注、未读、置顶、交互及未知字段。
function mergeNative(item, row, previous, projectedRunning) {
  const modified = milliseconds(item.lastModifiedTime)
  if (item.cloud || item.annotations?.archived || modified > row.modified || item.stepCount > row.steps) return
  const newer = modified < row.modified || item.stepCount < row.steps
  const patch = {}
  if (newer) {
    patch.lastModifiedTime = timestamp(row.modified)
    patch.stepCount = row.steps
    if (row.lastInput > milliseconds(item.lastUserInputTime)) patch.lastUserInputTime = timestamp(row.lastInput)
  }
  if (!row.preview && row.title && (newer || !previous || row.title !== previous.title || previous.preview)
    && row.title !== item.annotations?.title) {
    patch.annotations = { ...item.annotations, title: row.title }
  }
  const running = item.status === 2 || item.notFullyIdle
  if (!item.waitingSteps?.length && !item.killed && (newer || previous?.running !== row.running)
    && Boolean(running) !== row.running && (!running || projectedRunning)) {
    patch.status = row.running ? 2 : 1
    patch.notFullyIdle = row.running
  }
  if (Object.keys(patch).length) return { ...item, ...patch }
}

function reactFiber(node) {
  const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))
  return node[key]
}

/** agy 1.6.1 的相对时间组件只订阅活动秒数，空闲时不会再渲染。
 * 用官方无状态组件重新算出文字。只读当前摘要，避免用旧 Fiber 的时间覆盖新回复。 */
export function watchSidebarTimes(store, signal) {
  function refresh() {
    if (document.hidden) return
    const summaries = store.getState().trajectorySummaries?.summaries
    for (const node of document.querySelectorAll('span[data-screenshot-volatile]')) {
      const clock = reactFiber(node)?.return
      if (typeof clock?.type !== 'function' || clock.memoizedState || !clock.memoizedProps?.timeMs) continue
      const id = clock.return?.memoizedProps?.cascadeId
      const seconds = summaries?.[id]?.lastModifiedTime?.seconds
      if (seconds == null) continue
      try {
        const label = clock.type({ timeMs: Number(seconds) * 1000 })
        const text = label?.props?.children
        if (label?.type === 'span' && typeof text === 'string' && text !== node.textContent) node.textContent = text
      } catch {
        // 官方更换组件时保留原文字，目录订阅仍可正常工作。
      }
    }
  }
  const timer = setInterval(refresh, 30000)
  document.addEventListener('visibilitychange', refresh, { signal })
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
}

/** 通过 React Provider 取得官方 Redux，路由切换可能保留上一轮提交的 Fiber。 */
export function sidebarStore() {
  const node = document.querySelector('[data-lexical-editor="true"], a[href^="/c/"], [data-testid="agent-input-box"]')
  if (!node) return
  for (let fiber = reactFiber(node); fiber; fiber = fiber.return) {
    for (const provider of [fiber, fiber.alternate]) {
      const store = provider?.memoizedProps?.value?.store
      if (store?.getState?.()?.trajectorySummaries && store.subscribe && store.dispatch) return store
    }
  }
}

/** 每个页面单独跟踪补入的对象。官方替换了同一 ID 后就不能再按本地缺项删除它。 */
export function bindSidebar(store, currentId, failed) {
  const rows = new Map()
  const added = new Map()
  const working = new Map()
  const changed = new Map()
  let last, selected, queued, closed = false

  function reconcile() {
    queued = false
    if (closed) return
    const state = store.getState().trajectorySummaries
    if (typeof state.hasLoadedInitialSummaries !== 'boolean') throw new Error()
    if (!state.hasLoadedInitialSummaries || state.snapshotInFlight) return
    const { summaries } = state
    if (!summaries || !state.externalSummaries) throw new Error()
    selected = currentId()
    const updates = [], deletes = []
    for (const [id, item] of added) {
      if (summaries[id] !== item) added.delete(id)
      else if (!rows.has(id) && id !== selected && !state.pendingWorking?.[id] && !state.pendingAnnotations?.[id]) deletes.push(id)
    }
    for (const [id, item] of working) if (summaries[id] !== item) working.delete(id)
    for (const [id, row] of rows) {
      if (id === selected || state.pendingAnnotations?.[id] || state.pendingWorking?.[id] || state.externalSummaries[id]) continue
      const item = summaries[id]
      if (!item) {
        updates.push([id, summary(row)])
      } else if (changed.has(id)) {
        const update = mergeNative(item, row, changed.get(id), working.has(id) || added.has(id))
        if (update) updates.push([id, update])
      }
      changed.delete(id)
    }
    if (updates.length || deletes.length) {
      store.dispatch({ type: 'trajectorySummaries/applyStreamBatch', payload: { updates, deletes } })
      const next = store.getState().trajectorySummaries.summaries
      for (const id of deletes) added.delete(id)
      for (const [id, value] of updates) {
        const before = summaries[id]
        if (!next[id]) throw new Error()
        if (!before || added.has(id)) added.set(id, next[id])
        if (value.status === 2 && (working.has(id) || before?.status !== 2)) working.set(id, next[id])
        else working.delete(id)
      }
    }
    last = store.getState().trajectorySummaries
  }

  function schedule() {
    if (queued || closed) return
    queued = true
    queueMicrotask(() => {
      try {
        reconcile()
      } catch {
        close()
        failed()
      }
    })
  }
  // 不在 reducer 内派发。忽略自身已提交的结果，官方重新下发快照时只补缺项。
  const unsubscribe = store.subscribe(() => {
    if (last !== store.getState().trajectorySummaries || selected !== currentId()) schedule()
  })
  function close() {
    closed = true
    unsubscribe()
  }
  return {
    close,
    receive({ snapshot, updates, deletes }) {
      if (snapshot) {
        const next = new Set(snapshot.map(row => row.id))
        deletes = Array.from(rows.keys()).filter(id => !next.has(id))
      }
      for (const id of deletes) {
        rows.delete(id)
        changed.delete(id)
      }
      for (const row of snapshot ?? updates) {
        if (!changed.has(row.id)) changed.set(row.id, rows.get(row.id))
        rows.set(row.id, row)
      }
      schedule()
    },
  }
}
