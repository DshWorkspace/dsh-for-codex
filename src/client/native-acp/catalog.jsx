import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { installReadingAcknowledgements } from '@deepseek-ai/dsh-client-ui-session-status/src/client/acknowledge.ts'
import { acpHistorySupport } from '../../shared/acp-history.js'
import { harnessSessionId } from '../native-dsh/harness-controllers.js'
import { installUnreadStatus, publishPendingStatus } from '../native-dsh/live-status.js'
import { replaceMethod } from '../native-dsh/replace-method.js'
import { installArchiveView } from '../native-dsh/archive-view.jsx'
import { renderArchiveOrder } from '../native-dsh/archive-order.js'
import { renderArchiveSearch } from '../native-dsh/archive-search.js'
import { installMessageEdit } from '../native-dsh/message-edit.jsx'
import { installMessageSearch } from '../native-dsh/message-search.jsx'
import { installTurnFork } from '../native-dsh/turn-fork.jsx'
import { installTurnRevert } from '../native-dsh/turn-revert.jsx'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { deferAntigravityRead, installAntigravityWeb } from './antigravity-web.jsx'

function installCatalogAccess(ctx, combined) {
  const access = ctx.remoteAccess
  const original = access.source
  const denied = createSnapshotStore(false)
  return replaceMethod(access, 'source', function sourceAccess(kind, id, action) {
    if (kind === 'session') {
      const target = combined.sessions.acpSession(id)
      if (target && (action === 'session/rename' || action === 'session/fork')) {
        if (target.source.sessions.subagentAddress(target.raw)) return denied
        const support = acpHistorySupport(target.source.capabilities.getSnapshot())
        if (!support[action.slice('session/'.length)]) return denied
      }
    }
    if (kind === 'workspace' && action === 'workspace/archiveAllSessions' && !combined.archiveWorkspaceTarget(id)) return denied
    if (kind === 'workspace' && (action === 'workspace/delete' || action === 'workspace/rename')) {
      const members = combined.workspaceTargets(id)
      const editable = combined.manageWorkspace(id)
      if (members.length && !editable) return denied
    }
    return original.call(this, kind, id, action)
  })
}

/** 复用 DSH 可见、聚焦且正文已载入后的确认时机。标记写在真实来源自己的偏好中。 */
function installReading(ctx, combined, agents) {
  const { sessions } = combined
  const status = ctx.uiSession.sessionStatus
  const state = createSnapshotStore({ ready: true, items: {}, unreadIds: [] })
  const previous = status.mark
  const mark = replaceMethod(status, 'mark', async function mark(id, unread) {
    const target = sessions.acpSession(id)
    if (!target) return previous.call(this, id, unread)
    target.source.sessions.mark(target.raw, unread)
  })
  const sync = () => {
    const items = {}
    const unreadIds = []
    const pending = new Map()
    for (const { id, sessions: source } of agents) {
      const unread = new Set(source.unreadIds())
      const receipts = source.receipts.getSnapshot()
      for (const nativeId of source.list.getSnapshot().ids) {
        const sessionId = harnessSessionId(id, nativeId)
        const kind = source.list.getSnapshot().byId[nativeId]?.webWaiting
        if (kind) pending.set(sessionId, kind)
        const manualUnread = receipts[nativeId] === null
        if (unread.has(nativeId)) unreadIds.push(sessionId)
        // 目录只报告最后更新时间。用已呈现轮次检查自然未读，历史初次查看也会登记基准。
        const read = Object.hasOwn(receipts, nativeId) && !unread.has(nativeId)
        const last = source.binding(nativeId)?.eventSource.getSnapshot().entries
          .findLast(({ event }) => event.type === 'turn/end')
        items[sessionId] = { sessionId, manualUnread, completedTurn: last?.event.data.turn ?? 0,
          readTurn: read || manualUnread ? last?.event.data.turn ?? 0 : -1 }
      }
    }
    state.set({ ready: true, items, unreadIds, pendingInteractions: pending })
  }
  const stops = agents.flatMap(({ sessions }) => [sessions.list.subscribe(sync), sessions.receipts.subscribe(sync)])
  sync()
  const restore = installUnreadStatus(status, state, false, id => Boolean(sessions.acpSession(id)))
  const removePending = agents.some(agent => agent.web || agent.connection === 'opencode') && publishPendingStatus(state,
    ctx.uiSession.registerPendingInteraction(() => 0))
  installReadingAcknowledgements(ctx, sessions, { state,
    async acknowledge(id) {
      const target = sessions.acpSession(id)
      if (!target || (target.source.web && deferAntigravityRead(target.source.sessions.binding(target.raw)))) return
      target.source.sessions.mark(target.raw, false)
    },
  })
  return () => {
    for (const stop of stops) stop()
    if (removePending) removePending()
    restore()
    mark()
  }
}

/** 聚合页已由 Codex 安装共享入口。独立页面复用相同组件，不提供 Codex 线程路由。 */
export function installAcpCatalog(ctx, combined, agents, standalone = false) {
  installAntigravityWeb(ctx, combined, agents)
  ctx.inject(['remoteAccess'], scope => scope.effect(() => installCatalogAccess(scope, combined)))
  ctx.inject(['uiSession', 'uiSession.sessionStatus'], scope => {
    scope.effect(() => installReading(scope, combined, agents))
  })
  if (!standalone) return
  const noThread = () => undefined
  installArchiveView(ctx, undefined, noThread)
  installMessageEdit(ctx, noThread)
  installMessageSearch(ctx, noThread)
  installTurnFork(ctx)
  installTurnRevert(ctx, noThread)
  const search = async (query, signal, archivedFilter) => {
    const result = await combined.sessions.search(query, signal, { archivedFilter })
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  adaptSlot(ctx, 'sidebar.workspaces', item => item.locale === 'workspace', (inject, Native) => ({
    inject,
    component: props => renderArchiveOrder(renderArchiveSearch(Native, props, search)),
  }))
}
