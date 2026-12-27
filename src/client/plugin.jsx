import { installAggregateSearch } from './native-dsh/aggregate-search.js'
import { installInputSearch } from './native-dsh/input-search.js'
import { installGitGraphClient } from './native-dsh/git-graph.js'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { FileUploadRuntime } from '@deepseek-ai/dsh-client-file-upload/src/client/runtime.ts'
import { createCodexAdapter } from './codex-adapter.js'
import { createAcpAdapter } from './native-acp/adapter.js'
import { installAcpWorkspace } from './native-acp/workspace.js'
import { installAcpCatalog } from './native-acp/catalog.jsx'
import { installAcpManagement } from './native-acp/management.jsx'
import { installCodexSchedule } from './native-dsh/schedule.js'
import { installLiveStatus } from './native-dsh/live-status.jsx'
import { installToolRows } from './native-dsh/tool-rows.jsx'
import { installTurnChanges } from './native-dsh/turn-changes.jsx'
import { installPerformanceUsage } from './native-dsh/performance-usage.jsx'
import { installReplyActions } from './native-dsh/reply-actions.jsx'
import { installForkSource } from './native-dsh/fork-source.jsx'
import { installCodexSettings } from './native-dsh/codex-settings.jsx'
import { installTurnViews } from './native-dsh/turn-views.jsx'
import { installImageViews } from './native-dsh/image-view.jsx'
import { installSubmissionPreview } from './native-dsh/submission-preview.jsx'
import { installPlanDocuments } from './native-dsh/plan-document.jsx'
import { installAcpControls } from './native-acp/controls.jsx'
import { installNativeQuestions } from './native-dsh/question-ui.jsx'
import { installAcpSettings } from './native-acp/settings.jsx'
import { installStartupPage, provideSessionSource } from './native-dsh/session-source.jsx'
import { createHarnessControllers } from './native-dsh/harness-controllers.js'
import { withNativeControllers } from './native-dsh/native-controllers.js'
import { installWorkspaceMembership } from './native-dsh/workspace-membership.js'
import { installHarnessPicker } from './native-dsh/harness-picker.jsx'
import { installAccountQuota } from './native-dsh/account-quota.jsx'
import { createAggregateWorkspacePaths, provideWorkspacePreferenceKeys } from './native-dsh/aggregate-workspace-paths.js'
import { workspaceCacheKey } from './native-dsh/workspace-cache.js'
import { createAggregateWorkspaceOrder } from './native-dsh/aggregate-workspace-view.jsx'
import { clearUnavailableChildSelection, readAggregateSelection } from './native-dsh/harness-selection.js'
import { installWebMode } from './web-mode.jsx'
import { acpModeAgentId, webModePath } from '../shared/web-mode.js'
import { installClientSubscriptions } from './web-subscriptions.js'

export const inject = ['slots', 'locale', 'remote', 'contextMenus']

function installAggregatePage(ctx, signal, mode, open, native) {
  if (signal.aborted) return
  const codex = createCodexAdapter(ctx, signal, mode.standalone === true, true, open)
  const base = native?.workspaces ?? codex.workspaces
  const agents = (mode.acpAgents ?? []).map(agent => createAcpAdapter(ctx, signal, agent, base, open))
  // 停用后的来源只保留正在处理的会话，刷新仍能找回待审批或可取消的轮次。
  for (const agent of mode.drainingAcpAgents ?? []) agents.push({ ...createAcpAdapter(ctx, signal, agent, base, open), retiring: true })
  const sources = [{ ...codex, id: 'codex', name: 'Codex' }, ...agents]
  if (native) sources.unshift({ ...native, id: 'dsh', name: 'DSH' })
  const selected = readAggregateSelection()
  const displayId = selected?.subagentAddress?.childSessionId ?? selected?.sessionId
  const restore = displayId ? createSnapshotStore(false) : undefined
  const directories = sources.map(source => source.workspaces.list)
  for (const { id: sourceId, sessions: { list } } of sources) {
    directories.push({
      getSnapshot() {
        const { ids, byId } = list.getSnapshot()
        return { items: ids.flatMap(id => {
          const summary = byId[id]
          return summary?.cwd && (sourceId === 'dsh' || summary.blank) ? [{ path: summary.cwd }] : []
        }) }
      },
      subscribe: listener => list.subscribe(listener),
    })
  }
  const paths = createAggregateWorkspacePaths(signal, directories, workspaceCacheKey(mode, 'workspace-paths'))
  const workspaceOrder = createAggregateWorkspaceOrder()
  const workspaceAgents = createSnapshotStore(null, { persist: { name: 'dsh.aggregate.workspace-agents.v1' } })
  const combined = createHarnessControllers(sources, restore, native ? 'dsh' : 'codex', { paths, workspaceOrder, workspaceAgents })
  const { sourceId, nativeId } = combined.sessionIdentity(displayId)
  const selectedSource = sources.find(source => source.id === sourceId)
  if (!selectedSource?.loadSession) restore?.set(true)
  codex.start()
  provideSessionSource(ctx, combined)
  provideWorkspacePreferenceKeys(ctx, mode, combined)
  if (native) installWorkspaceMembership(ctx, native, id => combined.sessionIdentity(id).sourceId === 'dsh')
  const quotas = new Map(sources.filter(source => source.accountQuota && !source.retiring)
    .map(source => [source.id, source.accountQuota]))
  installAccountQuota(ctx, id => quotas.get(combined.sessionIdentity(id).sourceId))
  for (const agent of agents) {
    installInputSearch(ctx, agent.id, combined.sessionIdentity)
    void agent.start().catch(() => {})
  }
  if (restore && selectedSource?.loadSession) {
    // 服务立即注册给启动图，只有导航恢复等待保存的外部会话。超时后可打开原生会话。
    const saved = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
    void selectedSource.loadSession(nativeId, saved).catch(() => {}).finally(() => {
      if (selected.subagentAddress && !combined.sessions.list.getSnapshot().byId[displayId]) {
        clearUnavailableChildSelection(undefined, ctx.get('uiWorkspace')?.selection, selected)
      }
      restore.set(true)
    })
  }
  const draftPicker = installHarnessPicker(ctx, sources, combined)
  const codexModels = codex.installControls(combined, sources, draftPicker)
  installAggregateSearch(ctx, combined, draftPicker, codexModels)
  if (agents.length) {
    const ids = new Set(agents.map(agent => agent.id))
    const owns = id => ids.has(combined.sessionIdentity(id).sourceId)
    installAcpCatalog(ctx, combined, agents)
    installAcpControls(ctx, owns)
    installAcpManagement(ctx, owns)
  }
}

/** 独立 ACP 页面只装配指定 Agent，目录选择沿用同一个 DSH 工作区入口。 */
function installAcpPage(ctx, signal, agent, open) {
  // 对话壳依赖原生上传服务完成装配；ACP 消息仍按 Agent 声明的能力处理。
  ctx.plugin(FileUploadRuntime)
  const source = createAcpAdapter(ctx, signal, agent, undefined, open)
  const workspaceOrder = createSnapshotStore([], { persist: { name: `dsh.acp.${agent.id}.workspace-order` } })
  // 单来源也使用带来源的展示 ID，避免与 DSH 原生会话同名时复用状态或操作目标。
  const single = createHarnessControllers([source], undefined, source.id, { namespaceBase: true, workspaceOrder })
  const ready = createSnapshotStore(false)
  provideSessionSource(ctx, single)
  installInputSearch(ctx, source.id, single.sessionIdentity)
  provideWorkspacePreferenceKeys(ctx, globalThis.__DSH_CODEX_WEB_MODE__, single)
  if (source.accountQuota) installAccountQuota(ctx, () => source.accountQuota)
  const owns = id => typeof id === 'string' && id.startsWith(source.id + ':')
  installStartupPage(ctx, ready)
  installAcpWorkspace(ctx)
  installTurnViews(ctx, true)
  installReplyActions(ctx, owns)
  if (source.connection === 'opencode' || (source.brand === 'antigravity' && !source.web)) {
    installCodexSettings(ctx)
    installForkSource(ctx)
  }
  installPerformanceUsage(ctx, owns)
  installCodexSchedule(ctx, signal, open)
  installToolRows(ctx, owns)
  installTurnChanges(ctx)
  installImageViews(ctx)
  installSubmissionPreview(ctx, owns)
  installPlanDocuments(ctx, owns)
  installAcpCatalog(ctx, single, [source], true)
  installLiveStatus(ctx)
  installNativeQuestions(ctx, () => undefined)
  installAcpControls(ctx, owns)
  installAcpManagement(ctx, owns)
  void source.start().finally(() => ready.set(true))
}

export async function apply(ctx) {
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())
  let mode = globalThis.__DSH_CODEX_WEB_MODE__
  if (!mode) {
    // 官方 Web 可在当前页面热装插件。此时仍使用页面已加载的原生会话控制器。
    const response = await fetch(new URL(webModePath.slice(1) + '?mode=dsh', document.baseURI), {
      signal: controller.signal,
    })
    if (response.ok) mode = await response.json()
  }
  if (controller.signal.aborted) return
  const standalone = !mode || mode.standalone === true
  const pageMode = globalThis.__DSH_CODEX_WEB_MODE__?.mode
  const aggregate = pageMode === 'aggregate'
  const acpChoice = acpModeAgentId(pageMode)
  const refreshesSourceDirectory = aggregate || acpChoice !== undefined
    || standalone && new URL(location.href).searchParams.get('mode') !== 'codex'
  installAcpSettings(ctx, controller.signal, refreshesSourceDirectory ? mode?.acpAgents ?? [] : undefined)
  if (!standalone && !aggregate && !acpChoice && pageMode !== 'codex') {
    installWorkspaceMembership(ctx)
    provideWorkspacePreferenceKeys(ctx, { ...mode, mode: 'dsh' })
    installWebMode(ctx, mode)
    return
  }
  const open = await installClientSubscriptions(ctx)
  if (controller.signal.aborted) return
  if (!standalone) installGitGraphClient(ctx, aggregate || Boolean(acpChoice))
  if (aggregate) {
    if (standalone) installAggregatePage(ctx, controller.signal, mode, open)
    else await withNativeControllers(ctx, native => installAggregatePage(ctx, controller.signal, mode, open, native))
  } else if (acpChoice) {
    const agent = mode.acpAgents.find(source => source.id === acpChoice)
    if (agent) installAcpPage(ctx, controller.signal, agent, open)
  } else {
    const source = createCodexAdapter(ctx, controller.signal, standalone, false, open)
    provideSessionSource(ctx, source)
    provideWorkspacePreferenceKeys(ctx, { ...mode, mode: 'codex' })
    installAccountQuota(ctx, () => source.accountQuota)
    source.start()
    installStartupPage(ctx, source.startupReady)
    source.installControls()
  }
  // 聚合先接合原生工作区内部行为，模式入口作为独立控件放在其外层。
  if (mode && !controller.signal.aborted) installWebMode(ctx, mode)
}
