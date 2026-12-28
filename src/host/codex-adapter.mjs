import { installCodexInputs } from './codex-input-index.mjs'
import { installDelegation } from './codex-delegation.mjs'
import { join } from 'node:path'
import { createHistoryRoutes } from './history.mjs'
import { readCodex } from './app-server.mjs'
import { createDshTitleProvider } from './dsh-thread-title-provider.mjs'
import { resolveWorktreeCwd } from './git-worktrees.mjs'
import { installGitGraphHost } from './git-graph.mjs'
import { createThreadSubmissionQueue } from './thread-runtime.mjs'
import { createModelPreferences } from './model-preferences.mjs'
import { createSidebarTerminalOwners, installCodexSidebarTerminals } from './sidebar-terminals.mjs'
import { createVisualizeRoute, visualizeMaxBytes } from './visualize-preview.mjs'
import { createFileReferenceRoute } from './file-references.mjs'
import { createSessionExportRoute } from './session-export.mjs'
import { installCodexSchedule } from './schedule-for-codex.mjs'
import { acpScopePrefix } from '../shared/acp-files.js'
import { resolveAcpFileScope, resolveWorkspaceFileScope } from './workspace-paths.mjs'
import { codexFileScopePrefix } from '../shared/dual-web-entry.js'

/** 在同一 Host 插件作用域装配 Codex 服务及其共享提交队列。 */
export async function installCodexHost(ctx, signal, profile, standalone, register, codexAvailable, acpAvailable, getAcpRuntime) {
  // 保留已有 Profile 的偏好和索引，数据目录名独立于插件 ID。
  const cacheDirectory = process.env.DSH_CODEX_CACHE_DIR ?? (profile && join(profile.dir, 'dsh-codex'))
  const loadSessionMedia = async () => {
    const [{ createSessionMediaReferences }, fileSystem] = await Promise.all([
      import('../../dist/session-media-references.mjs'),
      ctx.loader.import('@deepseek-ai/dsh-fs'),
    ])
    return createSessionMediaReferences(fileSystem)
  }
  const readAcpFileScope = id => resolveAcpFileScope(id, acpAvailable() ? getAcpRuntime() : undefined)
  const readWorkspace = async (threadId, operationSignal = signal) => {
    if (threadId.startsWith(acpScopePrefix)) return (await readAcpFileScope(threadId))?.workspaceRoot
    const { thread } = await readCodex('thread/read', { threadId }, process.env.DSH_CODEX_SOCKET,
      AbortSignal.any([operationSignal, signal]))
    return thread.cwd
  }
  const readCodexFileScope = id => !id.startsWith(acpScopePrefix) && resolveWorkspaceFileScope(id, readWorkspace)
  if (standalone) {
    // 独立实例通过会话头适配原生文件服务。无法解析的草稿保持无作用域，避免退回默认目录。
    ctx.provide('sessions', { get: () => undefined })
    ctx.provide('sessionPersistence', { async stat(id) {
      const files = id.startsWith(acpScopePrefix) ? await readAcpFileScope(id) : await readCodexFileScope(id)
      if (files) return { header: { cwd: files.workspaceRoot } }
    } })
    ctx.provide('sandboxPolicy', { workspaceRoot: process.cwd() })
  }
  const submit = createThreadSubmissionQueue()
  const models = createModelPreferences(cacheDirectory)
  installDelegation(ctx, models, submit, codexAvailable)
  installCodexSchedule(ctx, register, submit, signal, getAcpRuntime, acp => acp ? acpAvailable() : codexAvailable(), models)
  const terminalOwners = createSidebarTerminalOwners()
  ctx.inject(['typert', 'subprocess', 'sandboxPolicy'], scope => installCodexSidebarTerminals(scope, {
    owners: terminalOwners,
    available: async id => id.startsWith(acpScopePrefix) ? Boolean(await readAcpFileScope(id)) : codexAvailable(),
    readWorkspace,
    // 与首发共享草稿的提交顺序，两个动作可以用同一选择创建并复用 Git 检出。
    resolveDraftWorktree: (draftId, cwd, selection, signal) => submit(draftId, () => resolveWorktreeCwd(cwd, selection, signal)),
  }))
  const inputs = installCodexInputs(ctx, process.env.DSH_CODEX_SOCKET, codexAvailable)
  for (const route of createHistoryRoutes(undefined, signal, cacheDirectory, ctx.attachments, submit,
    (draftId, threadId) => terminalOwners.associate(draftId, threadId), createDshTitleProvider(ctx), models, codexAvailable, inputs)) {
    register(route)
  }
  const [{ formatCodexMarkdown }, { formatSessionMarkdown }, sessionMedia] = await Promise.all([
    import('../../dist/session-markdown.mjs'),
    ctx.loader.import('@deepseek-ai/dsh-session-log-export'),
    standalone && loadSessionMedia(),
  ])
  if (sessionMedia) ctx.plugin(sessionMedia)
  const exportSession = createSessionExportRoute(process.env.DSH_CODEX_SOCKET, signal,
    (thread, turns, cancelled) => formatCodexMarkdown(thread, turns, formatSessionMarkdown, cancelled))
  register(exportSession)
  const { WorkspaceFileSearch, DEFAULT_FILE_SEARCH_MAX_RESULTS, DEFAULT_FILE_SEARCH_MAX_ENTRIES,
    DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES } = await import('../../dist/file-reference-search.mjs')
  const searchConfig = { maxResults: DEFAULT_FILE_SEARCH_MAX_RESULTS, maxEntries: DEFAULT_FILE_SEARCH_MAX_ENTRIES,
    excludedDirectories: DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES }
  ctx.inject(['workspaceFiles', 'typert'], scope => {
    const workspaceFileScope = scope.typert.lookups.get('workspaceFileScope')
    const usesLocation = () => scope.typert.local.get('workspaceFiles/readBytes')?.parameters[1].wire === 'location'
    // 外部会话只有一个经来源确认的本机目录。聚合项目的其他根和客户端的 hostId 都不授予权限。
    async function readFileScope(id, read = readCodexFileScope) {
      const files = await read(id)
      if (!files) return
      return usesLocation() ? { sessionId: files.sessionId, roots: [{ host: { kind: 'local' }, rootDir: files.workspaceRoot }] } : files
    }
    if (workspaceFileScope) {
      scope.typert.lookups.configure('workspaceFileScope', id => {
        if (id.startsWith(acpScopePrefix)) return readFileScope(id, readAcpFileScope)
        if (standalone) return readFileScope(id)
        if (!id.startsWith(codexFileScopePrefix)) return workspaceFileScope.resolve(id)
        if (codexAvailable()) return readFileScope(id.slice(codexFileScopePrefix.length))
      })
      if (!standalone) scope.inject(['gitGraph'], installGitGraphHost)
    }
    const search = cwd => new WorkspaceFileSearch(cwd, searchConfig)
    const references = createFileReferenceRoute(readFileScope, search, signal)
    register(createFileReferenceRoute(readAcpFileScope, search, signal, 'acp'), scope)
    const preview = createVisualizeRoute(async (threadId, path, signal) => {
      const files = await readFileScope(threadId)
      if (!files) throw new Error('找不到 Visualize 引用的工作区。')
      const { data } = await scope.workspaceFiles.readBytes(files, files.roots ? { path } : path, {
        range: { offset: 0, length: visualizeMaxBytes + 1 },
      }, signal)
      return data
    })
    register(preview, scope)
    register(references, scope)
  })
  // 仅复用 DSH 的目录选择入口。工作区列表和持久化仍由 Codex 提供。
  if (standalone) {
    const { DirectoryPickerController } = await ctx.loader.import('@deepseek-ai/dsh-api-workspace-controller')
    ctx.plugin(DirectoryPickerController)
  }
}
