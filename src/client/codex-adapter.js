import { acpWorkspaceIdentity } from './native-acp/workspace-id.js'
import { CodexFileUploadRuntime, installAggregateCodexFileUpload, installDraftFiles } from './native-dsh/file-upload.js'
import { installCodexFileScope } from './native-dsh/dual-workspace-files.js'
import { codexDisplaySessionId, codexNativeSessionId } from './native-dsh/codex-session-id.js'
import { createHistoryCatalog } from './catalog.js'
import { createCodexControllers } from './native-dsh/controllers.js'
import { loadCodexThread } from './native-dsh/catalog.js'
import { installLiveStatus } from './native-dsh/live-status.jsx'
import { installMessageSearch } from './native-dsh/message-search.jsx'
import { installArchiveView } from './native-dsh/archive-view.jsx'
import { installToolRows } from './native-dsh/tool-rows.jsx'
import { installTurnChanges } from './native-dsh/turn-changes.jsx'
import { installImageViews } from './native-dsh/image-view.jsx'
import { installSubmissionPreview } from './native-dsh/submission-preview.jsx'
import { installTurnFork } from './native-dsh/turn-fork.jsx'
import { installForkFeedback } from './native-dsh/fork-feedback.jsx'
import { installTurnRevert } from './native-dsh/turn-revert.jsx'
import { installMessageEdit } from './native-dsh/message-edit.jsx'
import { installFileDownloads } from './native-dsh/file-downloads.jsx'
import { installCommands } from './native-dsh/commands.jsx'
import { installPlanDocuments } from './native-dsh/plan-document.jsx'
import { installModelCalls } from './native-dsh/model-calls.jsx'
import { installModelPicker } from './native-dsh/model-picker.js'
import { installCodexSettings } from './native-dsh/codex-settings.jsx'
import { installHistoryPreferences } from './native-dsh/history-preferences.jsx'
import { installComposerPredictions } from './native-dsh/composer-predictions.jsx'
import { installThreadTitleSettings } from './native-dsh/thread-title-settings.jsx'
import { installThreadTitleHistory } from './native-dsh/thread-title-history.jsx'
import { installReadReceipts } from './native-dsh/read-receipts.jsx'
import { installComposer } from './native-dsh/composer.jsx'
import { installNativeQuestions } from './native-dsh/question-ui.jsx'
import { installCodexApprovals } from './native-dsh/approval-ui.jsx'
import { installVisualizePreview } from './native-dsh/visualize-preview.jsx'
import { installInlineAudio } from './native-dsh/inline-audio.jsx'
import { installSubagentActivity } from './native-dsh/subagent-activity.jsx'
import { installProjectWorkspaces } from './native-dsh/project-workspaces.js'
import { installFileReferences } from './native-dsh/file-references.js'
import { installWorkspaceLinks } from './native-dsh/workspace-links.jsx'
import { installHistoryDetails } from './native-dsh/history-details.jsx'
import { installPerformanceUsage } from './native-dsh/performance-usage.jsx'
import { installReplyActions } from './native-dsh/reply-actions.jsx'
import { installForkSource } from './native-dsh/fork-source.jsx'
import { installThreadReferences } from './native-dsh/thread-references.jsx'
import { installPermissions } from './native-dsh/permissions.js'
import { installBackgroundTerminals } from './native-dsh/background-terminals.jsx'
import { installSidebarTerminals } from './native-dsh/sidebar-terminal.js'
import { installCodexSkills } from './native-dsh/skills.js'
import { installCodexCapabilities } from './native-dsh/codex-capabilities.jsx'
import { installCodexMcpInteractions } from './native-dsh/mcp-interaction.jsx'
import { installWorktrees } from './native-dsh/worktree.jsx'
import { installSidebarBrand } from './native-dsh/branding.jsx'
import { installTurnViews } from './native-dsh/turn-views.jsx'
import { installCodexSchedule } from './native-dsh/schedule.js'
import { installInputSearch } from './native-dsh/input-search.js'

/** 为 DSH 提供 Codex 会话来源及按启动顺序挂载的专属控件。 */
export function createCodexAdapter(ctx, signal, standalone, aggregate, open) {
  const ownsSession = aggregate ? id => codexNativeSessionId(id) !== undefined : () => true
  const nativeThreadId = aggregate ? codexNativeSessionId : undefined
  const displaySessionId = aggregate ? codexDisplaySessionId : undefined
  if (!standalone) installCodexFileScope(ctx, true, aggregate)
  const catalog = createHistoryCatalog(signal, open)
  ctx.slots.provideRoot({ hooks: { codexHistory: catalog.store } })
  // 复用原生上传组件，文件走 Codex 的独立路由。
  if (aggregate) installAggregateCodexFileUpload(ctx, standalone)
  else ctx.plugin(CodexFileUploadRuntime)
  if (standalone) {
    installSidebarBrand(ctx)
    installCodexFileScope(ctx, false, aggregate)
  }
  const ownsWorkspace = id => ownsSession(id) || aggregate && acpWorkspaceIdentity(id)
  installDraftFiles(ctx, ownsWorkspace)
  installComposer(ctx, catalog.store, ownsSession)
  const moveSidebarTerminals = installSidebarTerminals(ctx, aggregate)
  const controllers = createCodexControllers(ctx, catalog, installForkFeedback(ctx), moveSidebarTerminals, aggregate, open)
  const { sessions, workspaces, startupReady, deleteSession } = controllers
  return {
    sessions,
    workspaces,
    startupReady,
    accountQuota: { id: 'codex', name: 'Codex', store: catalog.accountRateLimits },
    async loadSession(threadId, signal) {
      if (!sessions.list.getSnapshot().byId[threadId]) await loadCodexThread(catalog, threadId, signal)
    },
    start() {
      controllers.start()
      installCodexSchedule(ctx, signal, open, aggregate && !standalone)
    },
    installControls(aggregateWorkspaces, sources = [{ id: 'codex', sessions, workspaces }], draftPicker) {
      installInputSearch(ctx, 'codex', aggregateWorkspaces?.sessionIdentity ??
        (nativeId => ({ sourceId: 'codex', nativeId })), catalog.showExec)
      installTurnViews(ctx, aggregate)
      const preview = installProjectWorkspaces(ctx, catalog, aggregate, aggregateWorkspaces, sources, draftPicker)
      if (!aggregate && preview) startupReady.set(true)
      installFileReferences(ctx, catalog.store, aggregate)
      installWorkspaceLinks(ctx, ownsWorkspace)
      installHistoryDetails(ctx)
      installReplyActions(ctx, ownsWorkspace)
      installForkSource(ctx, (id, signal) => {
        if (ownsSession(id)) return loadCodexThread(catalog, aggregate ? nativeThreadId(id) : id, signal)
      })
      installPerformanceUsage(ctx, ownsWorkspace)
      installThreadTitleHistory(ctx)
      const renderDelegation = installThreadReferences(ctx, catalog, signal, displaySessionId, sources)
      installCodexSkills(ctx, aggregate)
      installCodexCapabilities(ctx)
      installWorktrees(ctx, catalog, nativeThreadId)
      installPermissions(ctx, catalog.store, signal, aggregate)
      installNativeQuestions(ctx, nativeThreadId)
      installCodexApprovals(ctx, ownsSession)
      installCodexMcpInteractions(ctx)
      installLiveStatus(ctx, catalog.store, aggregate)
      installMessageSearch(ctx, nativeThreadId)
      installArchiveView(ctx, deleteSession, nativeThreadId)
      installToolRows(ctx, ownsWorkspace, renderDelegation, ownsSession)
      installTurnChanges(ctx)
      installImageViews(ctx)
      installSubmissionPreview(ctx, ownsWorkspace)
      installVisualizePreview(ctx, nativeThreadId)
      installInlineAudio(ctx, ownsSession)
      installSubagentActivity(ctx, catalog, displaySessionId)
      installTurnFork(ctx)
      installTurnRevert(ctx, nativeThreadId)
      installMessageEdit(ctx, nativeThreadId)
      installFileDownloads(ctx)
      const { modelCatalog, loadModelCatalog } = installModelPicker(ctx, signal, aggregate)
      installCodexSettings(ctx, loadModelCatalog)
      installHistoryPreferences(ctx, signal)
      installComposerPredictions(ctx, signal, ownsSession, nativeThreadId)
      installThreadTitleSettings(ctx, signal, modelCatalog, loadModelCatalog)
      installCommands(ctx, nativeThreadId, draftPicker)
      installPlanDocuments(ctx, ownsSession)
      installModelCalls(ctx, ownsSession)
      installBackgroundTerminals(ctx, catalog.backgroundTerminals, nativeThreadId)
      installReadReceipts(ctx, catalog, nativeThreadId)
      return () => modelCatalog.getSnapshot().value
        ? { ok: true, value: modelCatalog.getSnapshot().value } : loadModelCatalog()
    },
  }
}
