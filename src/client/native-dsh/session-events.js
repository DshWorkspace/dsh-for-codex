import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { mergePages } from '../../shared/pages.js'
import { modelDefaultChanged, readPage } from '../api.js'
import { openLiveWatch } from '../live-watch.js'
import { afterHistoryPaint, readOlderHistory, readReconnectWindow } from '../history-pages.js'
import { inlineAttachmentId, readInlineCodexAttachments, readInlineUserImages } from '../native-chat/attachments.js'
import { projectCodexTurnUpdate, projectCodexTurns, projectUserContent } from '../native-chat/events.js'
import { createLiveTranscript } from '../native-chat/live.js'
import { trajectoryCoordinates } from '../native-chat/trajectory.js'
import { remoteFailure } from './catalog.js'
import { allowsDirectInput, subagentAddress } from './subagents.js'
import { messageAnchor } from './message-anchor.js'
import { modelSelectionOf } from '../../shared/model-selection.js'
import { permissionOf } from '../../shared/permissions.js'
import { planModeOf } from '../../shared/plan-mode.js'
import { goalCompletion } from '../../shared/goal-completion.js'
import { userInputText } from '../../shared/user-input.js'
import { projectAsyncQuestions, projectNativeQuestions } from './native-questions.js'

const emptyProjection = { getSnapshot: () => undefined, subscribe: () => () => {} }
const emptyTrajectory = trajectoryCoordinates([])

function questionItem(item) {
  return item?.type === 'userMessage' || (item?.type === 'agentMessage' && item.questions?.length)
}

function pageBounds(entry) {
  return entry && { beforeSeq: entry.event.seq, beforeTurn: entry.event.data.turn }
}

/** 给原版聊天渲染器提供由会话引用持有的原生历史、状态和待发送队列。 */
export function createCodexHistory(ctx, thread, catalog, retention, open) {
  const controller = new AbortController()
  const { signal } = controller
  const address = subagentAddress(thread)
  const state = createSnapshotStore({
    sessionId: thread.id,
    historyMode: thread.historyMode,
    ...(thread.localDraft && { localDraft: true }),
    archived: Boolean(thread.archived),
    canAcceptDirectInput: thread.canAcceptDirectInput,
    pendingSubmissions: [],
    running: false,
    subagent: address ? { address } : null,
    removed: false,
    openState: 'loading',
    openError: null,
    hasMore: false,
    historyWasPartial: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    promptError: null,
    goalError: null,
    blank: Boolean(thread.blank),
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
    goalRevision: 0,
    planMode: planModeOf(thread),
    planRevision: 0,
    live: { mode: 'connecting', reconnecting: false, status: thread.status, lastTurnStatus: undefined },
  })
  const events = createSnapshotStore({
    entries: [],
    readCodexTrajectory: () => emptyTrajectory,
    hasMore: false,
    revision: 0,
    change: { kind: 'replace', entries: [] },
  })
  const transcript = createLiveTranscript()
  const attachments = new Map()
  let queueImages = new Map()
  let cancelledToolCalls = new Map()
  const turnWorkingDirectories = Object.create(null)
  let goalInputs = {}
  let savedGoalCompletions = {}
  let goalCompletions = {}
  const announcedGoalCompletions = new Map()
  const todos = createSnapshotStore(undefined)
  const contextPressure = createSnapshotStore(undefined)
  const queueStore = createSnapshotStore([])
  const inbox = createSnapshotStore({ 'next-turn': [], 'next-step': [] })
  const codexQuestions = createSnapshotStore([])
  const codexApprovals = createSnapshotStore([])
  const codexMcpRequests = createSnapshotStore([])
  const historyDetails = createSnapshotStore({})
  const titleHistory = createSnapshotStore(new Map())
  const goalProjection = createSnapshotStore(undefined)
  const planProjection = createSnapshotStore(confirmedPlan(planModeOf(thread)))
  const permissions = createSnapshotStore({ permission: thread.webPermission })
  let recordedTurnPermission
  let lastSavedPermission
  let receivedSavedPermission = false
  let lastSavedPlanMode
  let planRevisionAtConnect = 0
  let goalRevisionAtConnect = 0
  const userQuestions = createSnapshotStore(projectNativeQuestions([]))
  const modelSelection = createSnapshotStore({ lastUsed: null, next: modelSelectionOf(thread) })
  const projections = new Map([['todos', todos], ['contextPressure', contextPressure], ['goal', goalProjection], ['plan', planProjection],
    ['modelSelection', modelSelection], ['inbox', inbox], ['codexQuestions', codexQuestions], ['userQuestions', userQuestions],
    ['codexApprovals', codexApprovals], ['codexMcpRequests', codexMcpRequests], ['permissions', permissions],
    ['historyDetails', historyDetails], ['titleHistory', titleHistory]])
  const partialTurns = new Map()
  const rows = []
  const rowsById = new Map()
  const liveTurns = new Map()
  const pendingRolloutTurns = new Set()
  const pendingQuestionReplies = new Map()
  let windowEntries = []
  let appendedEntries = []
  let rebuildWindow = false
  let asyncQuestionInputs
  let asyncQuestions = []
  let nextCursor
  let olderRequest
  let historyView
  let historyPreferences
  let progressiveHistory
  let prefetchView
  let historyDetailWork
  const historyViews = new Set()
  let queue = Promise.resolve()
  let opened = false
  let triedFallback = false
  let liveQuestions = []
  let watchingInteractions = false
  let itemCursor
  let markReady
  const ready = new Promise(resolve => { markReady = resolve })
  ctx.effect(() => () => {
    controller.abort()
    markReady()
  })

  function publish(prepended) {
    scheduleHistoryDetails()
    const previous = events.getSnapshot()
    const hasMore = Boolean(nextCursor)
    if (!rebuildWindow && !appendedEntries.length && !prepended?.length && previous.hasMore === hasMore) return
    let change
    if (rebuildWindow || (prepended ? appendedEntries.length : previous.hasMore !== hasMore)) {
      windowEntries = rows.flatMap(row => row.entries)
    } else if (prepended) {
      windowEntries = prepended.concat(windowEntries)
      change = { kind: 'prepend', entries: prepended }
    } else {
      if (windowEntries.length) change = { kind: 'append', entries: appendedEntries }
      for (const entry of appendedEntries) windowEntries.push(entry)
    }
    rebuildWindow = false
    appendedEntries = []
    // DSH 连续消费增量，只在首次折叠、错过修订或替换时需要完整窗口。旧快照仍绑定原来的长度。
    const backing = windowEntries
    const length = backing.length
    let entries
    let trajectory
    const readEntries = () => entries ??= backing.slice(0, length)
    change ??= { kind: 'replace', get entries() { return readEntries() } }
    events.set({
      get entries() { return readEntries() },
      readCodexTrajectory: () => trajectory ??= trajectoryCoordinates(backing, length),
      hasMore, revision: previous.revision + 1, change,
    })
  }

  function publishState({ mode, reconnecting, status, historyMode, canAcceptDirectInput, archived } = {}) {
    const lastTurn = transcript.getTurn(rows.at(-1)?.id)
    state.update(current => {
      if (mode !== undefined) current.live.mode = mode
      if (reconnecting !== undefined) current.live.reconnecting = reconnecting
      if (status !== undefined) current.live.status = status
      if (historyMode !== undefined) current.historyMode = historyMode
      if (canAcceptDirectInput !== undefined) {
        const nextAddress = subagentAddress(thread, canAcceptDirectInput)
        current.canAcceptDirectInput = canAcceptDirectInput
        if (nextAddress && current.subagent.address.mode !== nextAddress.mode) current.subagent.address = nextAddress
      }
      if (archived !== undefined) current.archived = Boolean(archived)
      current.live.lastTurnStatus = lastTurn?.status
      current.live.activeTurnId = lastTurn?.status === 'inProgress' ? lastTurn.id : undefined
      // 线程状态与已保存轮次各自到达。只有两者都确认运行时，输入栏才能对该轮插话。
      current.running = (current.live.mode === 'live' || current.live.mode === 'history')
        && current.live.status?.type === 'active' && current.live.activeTurnId !== undefined
      current.live.turnPermission = current.running && recordedTurnPermission?.turnId === current.live.activeTurnId
        ? recordedTurnPermission.permission : undefined
      current.hasMore = Boolean(nextCursor)
      current.historyWasPartial ||= current.hasMore
      if (lastTurn) current.blank = false
      if (opened) {
        current.openState = 'open'
        current.openError = null
      }
    })
    publishQuestions()
  }

  function applyThread(native) {
    publishState(native)
    publishModel(modelSelectionOf(native))
    if (native.status) catalog?.setStatus(thread.id, native.status)
  }

  function publishReadingReceipt(readState) {
    const row = rows.findLast(entry => entry.entries.at(-1)?.event.type === 'turn/end')
    const end = row?.entries.at(-1)?.event
    const newest = row?.entries.findLast(({ event }) => messageAnchor(event))?.event
    // Codex 的失败结果也可能产生未读。错误行可见之前，旧提示词不能代表已看到结果。
    const target = end?.data.reason.kind === 'error' ? { kind: 'turn-error', id: String(end.data.turn) }
      : newest && messageAnchor(newest)
    state.update(current => { current.reading = readState ? { readState, target } : undefined })
  }

  function publishModel(selection) {
    const previous = modelSelection.getSnapshot().next
    if ((previous && selection && previous.provider === selection.provider && previous.model === selection.model
      && previous.reasoningEffort === selection.reasoningEffort) || previous === selection) return
    modelSelection.set({ lastUsed: null, next: selection })
  }

  function publishPermission(permission) {
    if (permission && JSON.stringify(permissions.getSnapshot().permission) !== JSON.stringify(permission)) {
      permissions.set({ permission })
    }
  }

  function confirmedPlan(mode) {
    return mode === undefined ? undefined : { active: mode === 'plan', pending: false }
  }

  /** 命令回执与旁路通知可能交错。提交后的更新只填补期间没有收到的确认。 */
  function publishPlanMode(mode, expectedRevision = state.getSnapshot().planRevision) {
    if (!mode || expectedRevision !== state.getSnapshot().planRevision) return
    if (state.getSnapshot().planMode !== mode) planProjection.set(confirmedPlan(mode))
    state.update(current => { current.planMode = mode; current.planRevision++ })
  }

  function publishGoal(goal, expectedRevision = state.getSnapshot().goalRevision) {
    if (expectedRevision !== state.getSnapshot().goalRevision) return
    state.update(current => { current.goal = goal; current.goalRevision++ })
    // 只投影 GoalBar 所需的原生目标。Codex 的状态、时长和预算仍由原始快照提供。
    const blocked = goal?.status === 'blocked' || goal?.status === 'usageLimited' || goal?.status === 'budgetLimited'
    goalProjection.set(goal ? { goal: { id: `${goal.createdAt}:${goal.objective}`, revision: expectedRevision + 1,
      objective: goal.objective, phase: blocked ? 'blocked' : goal.status } } : null)
  }

  function cacheAttachments(images, replace = false) {
    const previous = new Map()
    for (const [id, entry] of images) {
      const cached = attachments.get(id)
      if (cached && !replace) continue
      previous.set(id, cached)
      attachments.set(id, entry)
    }
    return () => {
      for (const [id, cached] of previous) {
        if (cached) attachments.set(id, cached)
        else attachments.delete(id)
      }
    }
  }

  function projectionOptions(bounds) {
    return { provider: thread.modelProvider, createdAt: thread.createdAt, attachments, cancelledToolCalls,
      turnWorkingDirectories, goalInputs, goalCompletions, liveTurns, fileThreadId: thread.id, ...bounds }
  }

  function addOlderPage(page, images) {
    const turns = mergePages([], page.data.toReversed())
      .filter(turn => !transcript.getTurn(turn.id))
    const rollbackAttachments = cacheAttachments(images)
    let pageEntries
    try {
      const merged = turns.map(turn => transcript.reconcile(turn, withQuestionReplies(turn.id, turn.items)).turn)
      pageEntries = projectCodexTurns(merged, projectionOptions(pageBounds(rows[0]?.entries[0])))
    } catch (error) {
      // 页未发布时撤回本次新合并的轮次，重连仍能从原生记录重建。
      for (const { id } of turns) {
        transcript.forgetTurn(id)
        liveTurns.delete(id)
      }
      rollbackAttachments()
      throw error
    }
    for (const { id } of turns) pendingQuestionReplies.delete(id)
    const older = []
    for (const entry of pageEntries) {
      if (entry.event.type === 'turn/start') {
        const row = { id: entry.event.data.codexTurnId, entries: [] }
        older.push(row)
        rowsById.set(row.id, row)
      }
      older.at(-1).entries.push(entry)
    }
    rows.unshift(...older)
    nextCursor = page.nextCursor
    for (const turn of turns) {
      if (turn.itemsView === 'summary') trackHistoryDetail(turn)
    }
    return pageEntries
  }

  function withQuestionReplies(turnId, items = []) {
    const replies = pendingQuestionReplies.get(turnId)
    return replies ? [...items, ...replies] : items
  }

  async function updateTurn(turn, updates = turn.items ?? [], prefixIds, lifetime = signal) {
    const merged = transcript.reconcile(turn, withQuestionReplies(turn.id, updates), prefixIds)
    if (!merged) return
    const { turn: next, firstChanged, changes, rollback } = merged
    let rollbackAttachments
    try {
      const items = changes.flatMap(({ item }) => item.type === 'userMessage' ? [item] : [])
      if (items.length) {
        const images = await readInlineCodexAttachments([{ items }], lifetime)
        lifetime.throwIfAborted()
        rollbackAttachments = cacheAttachments(images, true)
      }
      renderTurn(next, firstChanged)
    } catch (error) {
      // 投影可能已推进轮次内的事件位置。撤回原生合并，让重放重新生成该轮事件。
      liveTurns.delete(next.id)
      rollbackAttachments?.()
      rollback()
      throw error
    }
    pendingQuestionReplies.delete(next.id)
    if (asyncQuestionInputs?.turnId === next.id && changes.some(({ item, previous }) => questionItem(item) || questionItem(previous))) {
      asyncQuestionInputs = undefined
    }
  }

  function renderTurn(next, firstChanged) {
    const row = rowsById.get(next.id)
    const existing = row?.entries
    const tailRow = rows.at(-1)
    const tail = tailRow?.entries
    const options = tail && {
      firstSeq: existing?.[0].event.seq ?? tail.at(-1).event.seq + 1,
      beforeTurn: existing ? existing[0].event.data.turn + 1 : tail[0].event.data.turn + 2,
    }
    const { offset, entries } = projectCodexTurnUpdate(next, projectionOptions(options), firstChanged)
    if (!row) {
      const added = { id: next.id, entries }
      rows.push(added)
      rowsById.set(next.id, added)
      for (const entry of entries) appendedEntries.push(entry)
      return
    }
    // 投影已保留前缀，只比较重新生成的后缀，以便未变化的事件继续保留对象身份。
    const length = offset + entries.length
    let changed = length < existing.length
    for (const [index, entry] of entries.entries()) {
      const current = existing[offset + index]
      if (!current) break
      if (JSON.stringify(current) === JSON.stringify(entry)) entries[index] = current
      else changed = true
    }
    if (!changed && length === existing.length) return
    if (!changed && row === tailRow) {
      for (let index = existing.length - offset; index < entries.length; index++) {
        const entry = entries[index]
        existing.push(entry)
        appendedEntries.push(entry)
      }
      return
    }
    rebuildWindow = true
    existing.length = offset
    for (const entry of entries) existing.push(entry)
    if (row === tailRow) return
    const index = rows.indexOf(row)
    const following = rows[index + 1]
    if (!following) return
    const overlap = row.entries.at(-1).event.seq - following.entries[0].event.seq + 1
    if (overlap <= 0) return
    for (const later of rows.slice(index + 1)) {
      later.entries = later.entries.map(entry => ({ ...entry, event: { ...entry.event, seq: entry.event.seq + overlap } }))
    }
  }

  function updateCancelledToolCalls(calls) {
    if (!calls) return
    const next = Map.groupBy(calls, call => call.turnId)
    for (const id of new Set([...cancelledToolCalls.keys(), ...next.keys()])) {
      const known = cancelledToolCalls.get(id)
      if (JSON.stringify(known) === JSON.stringify(next.get(id))) next.set(id, known)
      else if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
    cancelledToolCalls = next
  }

  function updateTurnDirectories(directories) {
    const updates = directories ? Object.entries(directories) : Object.keys(turnWorkingDirectories).map(id => [id, null])
    for (const [id, cwd] of updates) {
      if (turnWorkingDirectories[id] === (cwd ?? undefined)) continue
      if (cwd === null) delete turnWorkingDirectories[id]
      else turnWorkingDirectories[id] = cwd
      if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
  }

  function updateGoalHistory(inputs = goalInputs, savedCompletions = savedGoalCompletions) {
    const completions = { ...Object.fromEntries(announcedGoalCompletions), ...savedCompletions }
    for (const id of new Set([...Object.keys(goalInputs), ...Object.keys(inputs), ...Object.keys(goalCompletions), ...Object.keys(completions)])) {
      if (JSON.stringify(goalInputs[id]) === JSON.stringify(inputs[id])
        && goalCompletions[id]?.timeUsedSeconds === completions[id]?.timeUsedSeconds) continue
      if (rowsById.has(id)) pendingRolloutTurns.add(id)
    }
    goalInputs = inputs
    savedGoalCompletions = savedCompletions
    goalCompletions = completions
  }

  function publishRolloutTurns() {
    if (!pendingRolloutTurns.size) return
    // 补充事实可先于事件更新。投影失败时保留受影响轮次，重连仍会重新投影。
    for (const id of pendingRolloutTurns) {
      const turn = transcript.getTurn(id)
      if (turn) renderTurn(turn)
    }
    publish()
    pendingRolloutTurns.clear()
  }

  function publishGoalCompletion(goal, turnId) {
    const completion = goalCompletion(goal)
    if (!completion) return
    // 重连的目标快照没有轮次 ID。只在完成时间落入一个确定的轮次时补齐。
    if (turnId == null && Number.isFinite(goal.updatedAt)) {
      const matching = rows.filter(({ id }) => {
        const { startedAt, completedAt } = transcript.getTurn(id)
        return Number.isFinite(startedAt) && Number.isFinite(completedAt)
          && startedAt <= goal.updatedAt && goal.updatedAt <= completedAt
      })
      if (matching.length === 1) turnId = matching[0].id
    }
    if (turnId == null || announcedGoalCompletions.get(turnId)?.timeUsedSeconds === completion.timeUsedSeconds) return
    announcedGoalCompletions.set(turnId, completion)
    updateGoalHistory()
    publishRolloutTurns()
  }

  async function loadPage(cursor, lifetime = signal) {
    if (cursor && historyPreferences) {
      let page
      await readOlderHistory(thread.id, cursor, 1, value => { page = value }, lifetime)
      return page
    }
    const page = await readPage('turns', { threadId: thread.id, ...(cursor ? { cursor } : { opening: '1' }) }, lifetime)
    lifetime.throwIfAborted()
    return page
  }

  function forgetTurn(id) {
    // 图片在投影前按原生条目缓存，隐藏的消息也需要随轮次释放。
    for (const item of transcript.getTurn(id)?.items ?? []) {
      if (item.type !== 'userMessage') continue
      for (const index of item.content.keys()) attachments.delete(inlineAttachmentId(item.id, index))
    }
    transcript.forgetTurn(id)
    rowsById.delete(id)
    liveTurns.delete(id)
    partialTurns.get(id)?.controller?.abort()
    if (partialTurns.delete(id)) publishHistoryDetail(id)
    pendingRolloutTurns.delete(id)
    if (asyncQuestionInputs?.turnId === id) asyncQuestionInputs = undefined
    rebuildWindow = true
  }

  function clearHistory(cursor) {
    cancelProgressiveHistory()
    cancelHistoryDetails()
    nextCursor = cursor
    clearOlder()
    for (const { id } of rows) forgetTurn(id)
    rows.length = 0
    attachments.clear()
  }

  async function receiveSnapshot({ page, status, mode, readState, historyMode = page.historyMode, selection, planMode, goal,
    canAcceptDirectInput, archived, threadSummary, replace, replaying, reconnecting, preferences = page.preferences }, lifetime = signal) {
    if (page.titleUpdates) publishTitleHistory(page.titleUpdates)
    if (!opened || replace) {
      const images = await readInlineCodexAttachments(page.data, lifetime)
      lifetime.throwIfAborted()
      if (replace) clearHistory(page.nextCursor)
      const entries = addOlderPage(page, images)
      if (entries.length) rebuildWindow = true
      opened = true
    } else {
      const { cursor, anchorId, refreshed } = await readReconnectWindow(page, rows.length > 0,
        transcript.getTurn, loadPage, replaying, lifetime)
      const anchor = rows.findIndex(row => row.id === anchorId)
      if (anchor < 0) {
        // 断线期间整个已加载窗口可能被回退。游标已找不到交集时从实际快照重建。
        clearHistory(cursor)
      } else {
        // 最新快照可能来自 CLI 回退。只移除刷新窗口中的失效轮次，保留其前面的已加载历史。
        const currentIds = new Set(refreshed.map(turn => turn.id))
        for (let index = rows.length - 1; index >= anchor; index--) {
          if (currentIds.has(rows[index].id)) continue
          forgetTurn(rows[index].id)
          rows.splice(index, 1)
        }
      }
      if (!rows.length) nextCursor = cursor
      for (const turn of refreshed) {
        const previous = transcript.getTurn(turn.id)
        if (previous && turn.itemsView === 'summary') {
          const detail = partialTurns.get(turn.id)
          const known = new Map(previous.items.map(item => [item.id, item]))
          // 摘要可能首次包含刚完成的答复，同时避免预览覆盖已经读到的完整内容。
          const updates = turn.items.filter(item => !known.has(item.id)
            || (detail && (!item.historyPreview || known.get(item.id).historyPreview)))
          await updateTurn({ ...turn, itemsView: previous.itemsView }, updates)
          // 没有续读检查点时，重新从新快照的尾部回读，可以补齐两次快照之间的缺口。
          const beforeItem = turn.historyItemsBefore
          if (!itemCursor && turn === refreshed.at(-1) && (!beforeItem || !known.has(beforeItem))) {
            detail?.controller?.abort()
            trackHistoryDetail(turn)
          }
        } else if (partialTurns.has(turn.id) && turn.itemsView === 'full') {
          partialTurns.get(turn.id).controller?.abort()
          await updateTurn(turn, turn.items, turn.items.map(item => item.id))
          partialTurns.delete(turn.id)
          publishHistoryDetail(turn.id)
        } else {
          await updateTurn(turn)
          if (turn.itemsView === 'summary') trackHistoryDetail(turn)
        }
      }
    }
    publish()
    // 已开始合并的轮次保留在缓存中，旧连接不能在释放后更新实时状态或阅读回执。
    if (lifetime.aborted) return
    publishState({ mode, reconnecting, status, historyMode, canAcceptDirectInput, archived })
    if (threadSummary) publishThreadSummary(threadSummary)
    if (selection !== undefined) publishModel(selection)
    if (planMode && planMode !== state.getSnapshot().planMode) publishPlanMode(planMode)
    if (goal !== undefined && state.getSnapshot().goalRevision === goalRevisionAtConnect) {
      publishGoal(goal, goalRevisionAtConnect)
      publishGoalCompletion(goal)
    }
    if (!replace) {
      todos.set(undefined)
      contextPressure.set(undefined)
    }
    if (status) catalog?.setStatus(thread.id, status)
    publishReadingReceipt(readState)
    if (readState !== undefined) {
      if (replace) catalog?.setReadState(thread.id, readState)
      else catalog?.seedReadState(thread.id, readState)
    }
    historyPreferences ??= preferences
    markReady()
    scheduleHistoryPrefetch()
  }

  function fail(error) {
    if (signal.aborted) return
    state.update(current => {
      current.openError = remoteFailure(error.message)
      current.openState = 'error'
    })
    markReady()
  }

  function enqueue(operation, lifetime = signal) {
    queue = queue.then(() => {
      if (lifetime.aborted) return false
      return operation()
    }).catch(error => {
      if (!lifetime.aborted) fail(error)
      // 传输收到失败后从已确认游标续读，后续会话操作仍可在这个队列执行。
      return false
    })
    return queue
  }

  function publishQuestions() {
    const canAcceptDirectInput = allowsDirectInput(state.getSnapshot())
    const turnId = rows.at(-1)?.id
    const queued = queueStore.getSnapshot()
    const steers = inbox.getSnapshot().queuedSteers
    // 工具输出不会改变异步题面、已答消息或队列，保留这些输入对应的问答投影。
    if (!asyncQuestionInputs || asyncQuestionInputs.turnId !== turnId || asyncQuestionInputs.queued !== queued
      || asyncQuestionInputs.steers !== steers || asyncQuestionInputs.canAcceptDirectInput !== canAcceptDirectInput) {
      const awaitingDelivery = steers ? [...queued, ...steers.map(({ item }) => item)] : queued
      asyncQuestions = canAcceptDirectInput === false ? [] : projectAsyncQuestions(transcript.getTurn(turnId), awaitingDelivery)
      asyncQuestionInputs = { turnId, queued, steers, canAcceptDirectInput }
    }
    const requests = [...liveQuestions, ...asyncQuestions]
    if (JSON.stringify(requests) === JSON.stringify(codexQuestions.getSnapshot())) return
    codexQuestions.set(requests)
    userQuestions.set(projectNativeQuestions(requests))
  }

  function publishThreadSummary(summary) {
    // 线程读取不会报告归档筛选的标签。保留目录已确认的归档状态。
    catalog?.acceptThread({ ...summary, ...(state.getSnapshot().archived && { archived: true }) })
  }

  async function publishQueue(submissions, lifetime, steers = []) {
    const images = await Promise.all([...submissions, ...steers.map(({ item }) => item)]
      .map(({ id, input }) => readInlineUserImages(`queue:${id}`, input, lifetime, queueImages)))
    lifetime.throwIfAborted()
    // 待发缩略图只跟随当前队列，正文的原生图片缓存由历史引用持有。
    queueImages = new Map(images.flat().filter(Boolean))
    const projectQueuedContent = ({ id, input }) =>
      projectUserContent(`queue:${id}`, input, queueImages, { threadId: thread.id, queuedSubmissionId: id })
    const queuedSteers = steers.map(({ item, status }) => {
      const content = projectQueuedContent(item)
      const attachments = content.flatMap(part => {
        if (part.type === 'image') return [{ type: 'image', value: { previewUrl: queueImages.get(part.attachment.attachmentId).url } }]
        if (part.type === 'file') return [{ type: 'file', value: part.attachment }]
        return []
      })
      return { item, status, requestId: item.id, placement: 'queued', text: userInputText(content), attachments }
    })
    inbox.set({ 'next-turn': submissions.map(item => ({ id: item.id, role: 'user',
      source: { kind: 'user', rpcId: item.clientUserMessageId }, content: projectQueuedContent(item),
    })), 'next-step': [], ...(queuedSteers.length && { queuedSteers }) })
    queueStore.set(submissions)
    publishQuestions()
  }

  /** 主动核对插话时，保留在请求期间到达的较新队列推送。 */
  function captureQueueView() {
    const queueBefore = queueStore.getSnapshot()
    return (submissions, steers) => enqueue(async () => {
      if (queueStore.getSnapshot() === queueBefore) await publishQueue(submissions, signal, steers)
    })
  }

  function publishTitleHistory(updates) {
    const byTurn = new Map()
    for (const update of updates) {
      const turn = byTurn.get(update.turnId)
      if (turn) turn.push(update)
      else byTurn.set(update.turnId, [update])
    }
    titleHistory.set(byTurn)
  }

  function receive(frame, lifetime) {
    return enqueue(async () => {
      // SSE 快照合并后才表示会话恢复，HTTP 补读只提供可查看的历史。
      if (frame.type === 'snapshot') return receiveSnapshot({ ...frame, canAcceptDirectInput: frame.canAcceptDirectInput ?? null,
        reconnecting: false }, lifetime)
      if (frame.type === 'model-selection') return publishModel(frame.selection)
      if (frame.type === 'questions' && watchingInteractions) {
        liveQuestions = frame.requests
        return publishQuestions()
      }
      if (frame.type === 'approvals' && watchingInteractions) return codexApprovals.set(frame.requests)
      if (frame.type === 'mcp-requests' && watchingInteractions) return codexMcpRequests.set(frame.requests)
      if (frame.type === 'thread-summary') return publishThreadSummary(frame.thread)
      if (frame.type === 'history-details-changed') return refreshShownHistoryItems(frame.turnIds, lifetime)
      if (frame.type === 'title-history') return publishTitleHistory(frame.updates)
      if (frame.type === 'queue') return publishQueue(frame.submissions, lifetime, frame.steers)
      if (frame.type === 'reading-receipt') {
        publishReadingReceipt(frame.readState)
        return
      }
      if (frame.type === 'unread') return catalog?.applyUnread(frame)
      if (frame.type === 'rollout-facts') {
        if ('todos' in frame) todos.set(frame.todos ?? undefined)
        if ('contextPressure' in frame) contextPressure.set(frame.contextPressure ?? undefined)
        updateCancelledToolCalls(frame.cancelledToolCalls)
        if (frame.turnWorkingDirectories) updateTurnDirectories(frame.turnWorkingDirectories)
        if (frame.goalInputs || frame.goalCompletions) updateGoalHistory(frame.goalInputs, frame.goalCompletions)
        publishRolloutTurns()
        if ('turnPermission' in frame) {
          recordedTurnPermission = frame.turnPermission ?? undefined
          publishState()
        }
        const recorded = frame.permission
        if (recorded) {
          const saved = JSON.stringify(recorded)
          const { permission: current } = permissions.getSnapshot()
          // 初次历史扫描可晚于本次切换；之后仅在最新落盘设置改变时更新。
          if (saved !== lastSavedPermission && (current?.source !== 'runtime' || (receivedSavedPermission
            && (current.profileId !== recorded.profileId
              || (recorded.approvalPolicy && current.approvalPolicy !== recorded.approvalPolicy)
              || (recorded.approvalsReviewer && current.approvalsReviewer !== recorded.approvalsReviewer))))) publishPermission(recorded)
          lastSavedPermission = saved
          receivedSavedPermission = true
        }
        if (frame.planMode) {
          // 重连后的首次检查点可以补齐断线期间的变化，仍须让位给这次连接后已经收到的确认。
          const initial = lastSavedPlanMode === undefined
          if (frame.planMode !== lastSavedPlanMode && (!initial || state.getSnapshot().planRevision === planRevisionAtConnect)) {
            publishPlanMode(frame.planMode)
          }
          lastSavedPlanMode = frame.planMode
        }
        return
      }
      if (frame.type === 'change') {
        if (frame.onlyIfLoaded && !transcript.getTurn(frame.turn.id)) return
        await updateTurn(frame.turn, frame.items)
        publish()
        if (!lifetime.aborted) {
          if (frame.activityAt) catalog?.recordActivity?.([[thread.id, frame.activityAt]])
          publishState()
        }
      } else if (frame.type === 'notification') {
        const { method, params } = frame.notification
        if (method === 'thread/started' && params.thread?.id === thread.id) {
          applyThread(params.thread)
        } else if (method === 'thread/status/changed') {
          if (params.threadId === thread.id) publishState({ status: params.status })
          catalog?.setStatus(params.threadId, params.status)
        } else if (method === 'thread/readState/changed') {
          catalog?.setReadState(params.threadId, params.readState)
        } else if (method === 'thread/settings/updated') {
          const { effort, ...settings } = params.threadSettings
          publishModel(modelSelectionOf({ ...settings, reasoningEffort: effort }))
          publishPermission(permissionOf(settings))
          publishPlanMode(planModeOf(settings))
        } else if (method === 'thread/archived' || method === 'thread/unarchived') {
          publishState({ archived: method === 'thread/archived' })
        } else if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
          publishGoal(params.goal ?? null)
          publishGoalCompletion(params.goal, params.turnId)
        }
      }
    }, lifetime)
  }

  function changeMode(mode, lifetime) {
    return enqueue(async () => {
      // 新连接会重新扫描 rollout，旧文件被替换时不保留上一连接的补充条目。
      if (mode === 'connecting') {
        titleHistory.set(new Map())
        updateCancelledToolCalls([])
        updateTurnDirectories()
        updateGoalHistory({}, {})
        publishRolloutTurns()
        recordedTurnPermission = undefined
        lastSavedPlanMode = undefined
        planRevisionAtConnect = state.getSnapshot().planRevision
        goalRevisionAtConnect = state.getSnapshot().goalRevision
      }
      if (mode === 'disconnected') {
        liveQuestions = []
        codexApprovals.set([])
        codexMcpRequests.set([])
      }
      publishState({ mode, reconnecting: mode === 'disconnected' ? true : undefined })
      if (mode !== 'disconnected' || opened || triedFallback) return
      triedFallback = true
      try {
        const [page, info] = await Promise.all([
          loadPage(undefined, lifetime), readPage('thread-info', { threadId: thread.id, view: 'goal' }, lifetime).catch(() => undefined),
        ])
        await receiveSnapshot({ page, mode: 'history', goal: info?.goal }, lifetime)
      } finally {
        if (lifetime.aborted) triedFallback = false
      }
    }, lifetime)
  }

  function setHistoryLoadStatus(status) {
    state.update(current => {
      current.historyLoadStatus = status
      current.loadingOlder = status === 'loading'
    })
  }

  function clearOlder(status = 'idle') {
    const request = olderRequest
    olderRequest = undefined
    // 历史窗口可以在会话仍被查看时失效，旧页请求也随窗口结束。
    request?.controller.abort()
    if (state.getSnapshot().historyLoadStatus !== status) setHistoryLoadStatus(status)
  }

  function cancelProgressiveHistory() {
    prefetchView?.abort()
    prefetchView = undefined
    const pending = progressiveHistory
    progressiveHistory = undefined
    pending?.controller.abort()
  }

  /** 预取和手动加载共享当前游标。手动点击可接续已经发出的预读。 */
  function startProgressiveHistory(limit, manual) {
    if (!historyView || !nextCursor || limit <= 0) return
    if (progressiveHistory) {
      if (manual && progressiveHistory.delivered >= progressiveHistory.manualUntil) {
        progressiveHistory.manualUntil = progressiveHistory.delivered + limit
        progressiveHistory.limit = Math.max(progressiveHistory.limit, progressiveHistory.manualUntil)
      }
      return progressiveHistory.promise
    }
    const job = { controller: new AbortController(), manualUntil: manual ? limit : 0, limit, delivered: 0 }
    const lifetime = AbortSignal.any([signal, historyView.signal, job.controller.signal])
    const isManual = () => job.delivered < job.manualUntil
    progressiveHistory = job
    job.promise = Promise.resolve().then(async () => {
      let failed = false
      try {
        if (olderRequest) {
          const pending = olderRequest
          await pending.promise
          if (lifetime.aborted) return
          if (olderRequest === pending && pending.prepared) {
            const before = rows.length
            publishOlderInView(consumeOlder, isManual())
            job.delivered += rows.length - before
          }
        }
        // 每轮发布后让浏览器绘制，再推进下面一轮的游标。
        while (nextCursor && job.delivered < job.limit && !lifetime.aborted) {
          setHistoryLoadStatus('loading')
          let cursor = nextCursor
          await readOlderHistory(thread.id, cursor, job.limit - job.delivered, async page => {
            if (page.nextCursor === cursor) throw new Error('Codex 返回了重复的分页游标。')
            const images = await readInlineCodexAttachments(page.data, lifetime)
            const committed = await enqueue(() => {
              if (progressiveHistory !== job || nextCursor !== cursor) return false
              const before = rows.length
              try {
                publishOlderInView(() => {
                  publish(addOlderPage(page, images))
                  publishState()
                }, isManual())
              } catch { return false }
              job.delivered += rows.length - before
              return true
            }, lifetime)
            if (!committed) throw new Error('无法合并更早的历史。')
            cursor = page.nextCursor
            await afterHistoryPaint(lifetime)
            return !lifetime.aborted
          }, lifetime)
        }
      } catch {
        failed = !lifetime.aborted && isManual()
      } finally {
        if (progressiveHistory === job) {
          progressiveHistory = undefined
          setHistoryLoadStatus(failed ? 'error' : 'idle')
        }
      }
    })
    return job.promise
  }

  function publishOlderInView(operation, manual) {
    const publish = [...historyViews].reduce((next, view) => () => view.prepend(next, { manual }), operation)
    return publish()
  }

  function scheduleHistoryPrefetch() {
    if (!historyPreferences?.prefetch || !historyView || !historyViews.size || !opened || !nextCursor
      || prefetchView || !watchingInteractions || rows.length >= historyPreferences.openTurns) return
    const pending = new AbortController()
    prefetchView = pending
    const lifetime = AbortSignal.any([signal, historyView.signal, pending.signal])
    void afterHistoryPaint(lifetime).then(() => {
      if (!lifetime.aborted && watchingInteractions) startProgressiveHistory(historyPreferences.openTurns - rows.length, false)
    })
  }

  /** DSH 在挂载聊天视图时提供定位回调；视图释放后丢弃未显示的结果。 */
  function attachHistoryView(view) {
    historyViews.add(view)
    scheduleHistoryPrefetch()
    scheduleHistoryDetails()
    return () => {
      historyViews.delete(view)
      if (!historyViews.size) {
        cancelProgressiveHistory()
        cancelHistoryDetails()
        if (!olderRequest) setHistoryLoadStatus('idle')
      }
    }
  }

  function startEarlier() {
    if (!historyPreferences || !opened || !historyView || !nextCursor) return false
    void startProgressiveHistory(historyPreferences.manualTurns, true)
    return true
  }

  function publishHistoryDetail(turnId) {
    const detail = partialTurns.get(turnId)
    historyDetails.update(current => {
      if (detail) current[turnId] = { loading: Boolean(detail.request), error: detail.error }
      else delete current[turnId]
    })
  }

  function trackHistoryDetail(turn) {
    const beforeItem = turn.historyItemsBefore
    partialTurns.set(turn.id, { ids: beforeItem ? [beforeItem] : [], beforeItem,
      summaryIds: turn.items.map(item => item.id), error: false })
    publishHistoryDetail(turn.id)
  }

  function cancelHistoryDetails() {
    historyDetailWork?.abort()
    historyDetailWork = undefined
    for (const detail of partialTurns.values()) detail.controller?.abort()
  }

  /** 首屏预算只影响第一批投影。已显示的摘要按从新到旧补齐，各页之间让浏览器绘制。 */
  function scheduleHistoryDetails() {
    if (historyDetailWork || !historyView || !historyViews.size || !watchingInteractions || signal.aborted) return
    const nextTurn = () => rows.findLast(({ id }) => partialTurns.has(id) && !partialTurns.get(id).error)
    if (!nextTurn()) return
    const pending = new AbortController()
    historyDetailWork = pending
    const lifetime = AbortSignal.any([signal, historyView.signal, pending.signal])
    void (async () => {
      try {
        while (!lifetime.aborted) {
          await afterHistoryPaint(lifetime)
          const row = nextTurn()
          if (!row || lifetime.aborted) break
          await loadHistoryDetails(row.id, lifetime)
        }
      } finally {
        if (historyDetailWork === pending) historyDetailWork = undefined
      }
    })()
  }

  async function refreshShownHistoryItems(turnIds, lifetime) {
    for (const turnId of turnIds) {
      // 已展开的原生工具可能原地完成，线程级追加游标仍指向同一条记录。
      const ids = transcript.getTurn(turnId)?.items.filter(item => item.status === 'inProgress').map(item => item.id) ?? []
      for (let offset = 0; offset < ids.length && !lifetime.aborted; offset += 100) {
        const params = new URLSearchParams({ threadId: thread.id, turnId })
        for (const id of ids.slice(offset, offset + 100)) params.append('itemId', id)
        try {
          const { data } = await readPage('history-items', params, lifetime)
          if (!lifetime.aborted) await updateTurn({ id: turnId }, data, undefined, lifetime)
        } catch { /* 下次落盘再核对已经展开的活动条目。 */ }
      }
    }
    publish()
  }

  /** 轮内读取与实时条目以同一个原生 ID 窗口合并，展示顺序沿用原生时间线。 */
  async function loadHistoryDetails(turnId, owner = signal) {
    const detail = partialTurns.get(turnId)
    if (!detail || !historyView) return false
    if (detail.request) return detail.request
    const controller = new AbortController()
    detail.controller = controller
    const lifetime = AbortSignal.any([owner, signal, historyView.signal, controller.signal])
    const cursor = detail.cursor
    const descending = state.getSnapshot().historyMode === 'paginated'
    detail.error = false
    detail.request = Promise.resolve().then(async () => {
      try {
        const page = await readPage('history-items', { threadId: thread.id, turnId, ...(cursor && { cursor }),
          ...(descending && { sortDirection: 'desc' }), ...(!cursor && detail.beforeItem && { beforeItem: detail.beforeItem }) }, lifetime)
        if (cursor && page.nextCursor === cursor) throw new Error('Codex 返回了重复的分页游标。')
        return await enqueue(async () => {
          if (partialTurns.get(turnId) !== detail) return false
          const pageIds = page.data.map(item => item.id)
          const ids = descending ? pageIds.reverse().concat(detail.ids) : detail.ids.concat(pageIds)
          const order = descending && page.nextCursor
            ? detail.summaryIds.filter(id => !ids.includes(id)).concat(ids) : ids
          try {
            await updateTurn({ id: turnId, itemsView: page.nextCursor ? 'summary' : 'full' }, page.data, order, lifetime)
          } catch {
            detail.error = !lifetime.aborted
            return false
          }
          if (partialTurns.get(turnId) !== detail || lifetime.aborted) return false
          detail.ids = ids
          detail.cursor = page.nextCursor
          if (!page.nextCursor) partialTurns.delete(turnId)
          publishOlderInView(() => {
            publish()
            publishState()
            publishQuestions()
          }, owner === signal)
          return true
        }, lifetime)
      } catch {
        detail.error = !lifetime.aborted
        return false
      } finally {
        detail.request = undefined
        detail.controller = undefined
        if (partialTurns.get(turnId) === detail || !partialTurns.has(turnId)) publishHistoryDetail(turnId)
        scheduleHistoryDetails()
      }
    })
    publishHistoryDetail(turnId)
    return detail.request
  }

  /** DSH 在插入旧页前先记录当前阅读位置，搜索定位则直接使用同一页。 */
  async function loadOlder({ deferConsumption = false } = {}) {
    if (!historyView || signal.aborted) return
    if (!opened) {
      if (state.getSnapshot().openState !== 'error') return
      const lifetime = AbortSignal.any([signal, historyView.signal])
      await enqueue(async () => {
        if (!opened) await receiveSnapshot({ page: await loadPage(undefined, lifetime), mode: 'history' }, lifetime)
      }, lifetime)
      return
    }
    if (!nextCursor) return
    if (progressiveHistory) {
      await progressiveHistory.promise
      return
    }
    if (!olderRequest) {
      const cursor = nextCursor
      const requestController = new AbortController()
      const lifetime = AbortSignal.any([signal, historyView.signal, requestController.signal])
      const request = { cursor, lifetime, controller: requestController }
      olderRequest = request
      request.promise = Promise.resolve().then(async () => {
        try {
          lifetime.throwIfAborted()
          const page = await loadPage(cursor, lifetime)
          if (page.nextCursor === cursor) throw new Error('Codex 返回了重复的分页游标。')
          const images = await readInlineCodexAttachments(page.data, lifetime)
          if (olderRequest !== request || lifetime.aborted) return
          request.prepared = { page, images }
          setHistoryLoadStatus('pendingConsumption')
        } catch {
          if (olderRequest === request && !lifetime.aborted) clearOlder('error')
        }
      })
      setHistoryLoadStatus('loading')
    }
    const request = olderRequest
    await request?.promise
    if (request && olderRequest === request && (!deferConsumption || request.prepared?.page.data.length === 0)) consumeOlder()
  }

  function consumeOlder() {
    const request = olderRequest
    if (!request?.prepared || request.lifetime.aborted) return false
    if (request.cursor !== nextCursor) {
      clearOlder()
      return false
    }
    const { page, images } = request.prepared
    // 发布会同步通知订阅方，同一页在通知期间也只能消费一次。
    request.prepared = undefined
    publish(addOlderPage(page, images))
    publishState()
    if (olderRequest === request) clearOlder()
    return true
  }

  async function loadThrough(seq) {
    const view = historyView?.signal
    while (view && !view.aborted && !signal.aborted && nextCursor && events.getSnapshot().entries[0]?.event.seq > seq) {
      const cursor = nextCursor
      await loadOlder()
      if (cursor === nextCursor) return
    }
  }

  async function loadTurn(turnId, requestSignal = signal) {
    const startingView = historyView?.signal
    await ready
    const view = startingView ?? historyView?.signal
    while (!signal.aborted && !requestSignal.aborted && !view?.aborted) {
      const row = rowsById.get(turnId)
      if (row) return row
      const cursor = nextCursor
      if (!cursor || !view) return
      await loadOlder()
      if (cursor === nextCursor) return
    }
  }

  function planMarkdown(turnId, itemId) {
    return transcript.getTurn(turnId)?.items.find(item => item.type === 'plan' && item.id === itemId)?.text
  }

  /** 定位命中消息，沿用聊天的历史页和现有阅读窗口。 */
  async function findMessage({ turnId, itemId }, requestSignal) {
    const row = await loadTurn(turnId, requestSignal)
    while (row && !requestSignal?.aborted) {
      for (const { event } of row.entries) {
        if ((event.data.message?.id ?? event.data.id) !== itemId) continue
        if (partialTurns.has(turnId) && transcript.getTurn(turnId)?.items.some(item => item.id === itemId && item.historyPreview)) break
        const anchor = messageAnchor(event)
        if (anchor) return anchor
      }
      if (!partialTurns.has(turnId) || !await loadHistoryDetails(turnId)) return
    }
  }

  function turnAtEnd(seq) {
    return rows.find(({ entries }) => {
      const { event } = entries.at(-1)
      return event.type === 'turn/end' && event.seq === seq
    })?.id
  }

  function rowAtTurn(turn) {
    return rows.find(({ entries }) => entries[0].event.data.turn === turn)
  }

  function finishedTurnOfReply(messageId) {
    return rows.find(({ entries }) => entries.at(-1).event.type === 'turn/end' && entries.some(({ event }) =>
      event.type === 'assistant/message' && event.data.message.id === messageId))?.id
  }

  function latestTurnId() {
    return rows.at(-1)?.id
  }

  function editableInput(turn, sequence) {
    const row = rowAtTurn(turn)
    const source = transcript.getTurn(row?.id)
    if (!source || source.status === 'inProgress' || partialTurns.has(source.id)) return
    const input = row.entries.find(({ event }) => event.type === 'user/message')?.event
    const message = source.items.find(item => item.type === 'userMessage')
    // 问答可在轮首投影为问答卡，后续第一个可见的普通气泡仍然属于插话。
    if (!message || input?.seq !== sequence || input?.data.id !== message.id) return
    return { beforeTurnId: source.id, itemId: message.id, text: userInputText(message.content), headTurnId: latestTurnId(),
      hasAttachments: input.data.content.some(part => part.type !== 'text') }
  }

  const visibleCatalog = catalog?.store
  let catalogCapability = thread.canAcceptDirectInput ?? null
  let watch
  function syncWatch() {
    if (signal.aborted) return
    const snapshot = visibleCatalog?.getSnapshot()
    const child = snapshot?.childThreads?.[thread.id]
    const capability = child?.canAcceptDirectInput ?? null
    if (child && capability !== catalogCapability) {
      // 目录收到加载或卸载通知后会重新读取原生摘要，当前视图复用同一份能力值。
      catalogCapability = capability
      publishState({ canAcceptDirectInput: capability })
    }
    const connected = !retention || Boolean(retention.getSnapshot().connectionCount)
    const selected = connected && (!visibleCatalog || snapshot?.selected?.id === thread.id)
    if (Boolean(watch) === connected && selected === watchingInteractions) return
    // 最近会话继续保留已发布的窗口，最后一个连接引用释放时取消尚未发布的请求。
    if (connected) historyView ??= new AbortController()
    else {
      historyView?.abort()
      historyView = undefined
      historyPreferences = undefined
      cancelProgressiveHistory()
      clearOlder()
    }
    watchingInteractions = selected
    if (selected) {
      scheduleHistoryPrefetch()
      scheduleHistoryDetails()
    } else cancelHistoryDetails()
    watch?.abort()
    const nextWatch = connected ? new AbortController() : undefined
    watch = nextWatch
    triedFallback = false
    if (!selected) {
      liveQuestions = []
      codexApprovals.set([])
      codexMcpRequests.set([])
    }
    if (!nextWatch) {
      publishState({ mode: 'disconnected', reconnecting: false })
      return
    }
    if (!selected) publishQuestions()
    const lifetime = AbortSignal.any([signal, nextWatch.signal])
    openLiveWatch(thread.id, {
      receive, changeMode, queue: true, questions: selected, itemCursor,
      // 队列可能在等其他操作。只有当前连接的检查点可以推进会话游标。
      checkpoint: (cursor, connection) => enqueue(() => { itemCursor = cursor }, connection),
    }, lifetime, open)
  }
  if (thread.localDraft) {
    opened = true
    publishState({ mode: 'history', status: thread.status })
    markReady()
    let modelRead = 0
    function reloadModelDefault() {
      const revision = ++modelRead
      void readPage('models', { cwd: thread.cwd }, signal).then(({ default: model }) => {
        if (!signal.aborted && revision === modelRead) publishModel(model)
      }).catch(() => { /* 模型菜单仍可使用 Codex 的通用目录。 */ })
    }
    window.addEventListener(modelDefaultChanged, reloadModelDefault, { signal })
    reloadModelDefault()
  } else if (visibleCatalog || retention) {
    ctx.effect(() => {
      const stopCatalog = visibleCatalog?.subscribe(syncWatch)
      const stopRetention = retention?.subscribe(syncWatch)
      queueMicrotask(syncWatch)
      return () => { stopCatalog?.(); stopRetention?.(); watch?.abort() }
    })
  } else syncWatch()
  return {
    events,
    ready,
    activeTurnId: () => state.getSnapshot().running ? state.getSnapshot().live.activeTurnId : undefined,
    queueStore,
    captureQueueView,
    updateState: edit => state.update(edit),
    session: {
      getSnapshot: state.getSnapshot,
      subscribe: state.subscribe,
      loadOlder,
      startEarlier,
      attachHistoryView,
      loadHistoryDetails,
      consumeOlder,
      loadThrough,
      planMarkdown,
      async readPlanMarkdown(turnId, itemId, requestSignal) {
        await loadTurn(turnId, requestSignal)
        let markdown = planMarkdown(turnId, itemId)
        while (markdown === undefined && !requestSignal?.aborted && partialTurns.has(turnId)) {
          if (!await loadHistoryDetails(turnId)) break
          markdown = planMarkdown(turnId, itemId)
        }
        return markdown
      },
      findMessage,
      turnAtEnd,
      finishedTurnOfReply,
      latestTurnId,
      editableInput,
      publishModel,
      publishPermission,
      publishPlanMode,
      setPlanChanging: value => state.update(current => { current.planChanging = value }),
      publishGoal,
      /** 实时问答的 JSON-RPC 回执没有对应公开消息。在当前历史窗口内保留已确认的遮罩答复。 */
      publishQuestionReply(turnId, itemId, clientId, replies) {
        return enqueue(async () => {
          const saved = pendingQuestionReplies.get(turnId) ?? []
          saved.push({ id: `codex:question-reply:${turnId}:${itemId}`, type: 'codexQuestionReply',
            itemId, clientId, replies, completedAtMs: Date.now() })
          pendingQuestionReplies.set(turnId, saved)
          // 实时请求可以早于原生轮次写入。现有气泡会等该轮载入后再交接。
          if (!transcript.getTurn(turnId)) return
          await updateTurn({ id: turnId })
          publish()
        })
      },
      projections: { faceOf: key => projections.get(key) ?? emptyProjection },
      queuedImageUrl: id => queueImages.get(id)?.url,
      async readAttachment({ attachmentId }) {
        const value = attachments.get(attachmentId)
        return value
          ? { ok: true, value: { attachment: value.attachment, data: value.data } }
          : { ok: false, error: remoteFailure('此附件无法从 Codex 历史接口读取。') }
      },
    },
  }
}
