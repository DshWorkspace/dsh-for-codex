import { inputResponse } from './input-stream.mjs'
import { isAbsolute, join } from 'node:path'
import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'
import { searchUserInputs } from './user-input-search.mjs'
import { CodexRpcError, readCodex, withCodexReader } from './app-server.mjs'
import { catalogSourceKinds, createCatalogReader, readArchivedCatalog, readChildThreads, readProjectPage, readThreadSummary } from './catalog.mjs'
import { createWatchRoute } from './live-watch.mjs'
import { createImageViewRoute } from './rollout-images.mjs'
import { readLatestTurn, readThreadTurns } from './live-history.mjs'
import { createThreadActionRoute } from './thread-actions.mjs'
import { createProjectActionRoute, createProjectOpener } from './project-actions.mjs'
import { createPermissionActions } from './permissions.mjs'
import { createConversationActionRoute, createPromptActions } from './conversation-actions.mjs'
import { createQuestionBridge } from './question-bridge.mjs'
import { createAsyncQuestionActionRoute } from './async-question-actions.mjs'
import { createModelDefaultRoute, readModelCatalog } from './models.mjs'
import { resolveWorkspacePaths } from './workspace-paths.mjs'
import { createThreadSubmissionQueue, isArchived } from './thread-runtime.mjs'
import { createBackgroundTerminalMonitor, readBackgroundTerminals } from './background-terminals.mjs'
import { createCommandActionRoute, readPlanModes, selectPlanMode } from './command-actions.mjs'
import { planModeOf } from '../shared/plan-mode.js'
import { createSkillsRoute } from './skills.mjs'
import { createCodexPluginRoutes } from './codex-plugins.mjs'
import { createCodexMcpRoutes } from './codex-mcp.mjs'
import { createWorktreeRoutes } from './worktree-actions.mjs'
import { createQueuedSteers } from './queued-steers.mjs'
import { createFileUploads } from './file-uploads.mjs'
import { createFirstSubmission } from './first-submission.mjs'
import { readThreadReferenceCandidates } from './thread-references.mjs'
import { createModelPreferences } from './model-preferences.mjs'
import { withModelDefault } from '../shared/model-selection.js'
import { createThreadTitles } from './thread-titles.mjs'
import { createAuxiliaryStructuredRoute } from './codex-ephemeral.mjs'
import { createHistoryPreferences } from './history-preferences.mjs'
import { createComposerPredictions } from './composer-predictions.mjs'
import { createOlderHistoryRoute, readOpeningFallback, readTurnDetails } from './history-pages.mjs'

function optionalParams(query, keys) {
  const result = {}
  for (const key of keys) {
    if (query.has(key)) result[key] = query.get(key)
  }
  return result
}

function requiredParam(query, key, message) {
  const value = query.get(key)
  if (!value?.trim()) throw new CodexRpcError({ code: -32602, message })
  return value
}

/** 侧栏与用户输入搜索遵循同一套候选范围和排序。 */
function threadSearchParams(searchTerm, limit, includeExec, archived, cursor) {
  return { searchTerm, sortKey: 'updated_at', limit, cursor,
    ...(includeExec && { sourceKinds: catalogSourceKinds }), ...(archived && { archived: true }) }
}

function unavailable(error) {
  if (error.code === -32601 || error.code === -32602) return null
  throw error
}

async function readThreadTerminals(request, threadId, status) {
  if (status === 'notLoaded') return []
  if (!status) return undefined

  try {
    return await readBackgroundTerminals(request, threadId)
  } catch (error) {
    // 线程可能在两次原生调用之间卸载，重读运行时状态再区分空列表和请求错误。
    if (error.code === -32600 || error.code === -32602) {
      const { thread } = await request('thread/read', { threadId })
      if (thread?.status?.type === 'notLoaded') return []
    }
    return unavailable(error)
  }
}

/** 将 Codex 浏览与会话管理入口注册在 DSH 的受保护 API 下。 */
export function createHistoryRoutes(socketPath = process.env.DSH_CODEX_SOCKET, ownerSignal, cacheDirectory, attachmentStore,
  submit = createThreadSubmissionQueue(), onDraftAccepted, dshTitles, models = createModelPreferences(cacheDirectory), available, inputs) {
  const readCatalog = createCatalogReader(socketPath, ownerSignal, cacheDirectory, inputs)
  const questions = createQuestionBridge(socketPath, ownerSignal)
  const steers = createQueuedSteers()
  const imageViews = new Map()
  const files = attachmentStore && createFileUploads(attachmentStore, socketPath, ownerSignal, steers)
  const openProject = createProjectOpener()
  const backgroundTerminals = createBackgroundTerminalMonitor(socketPath, ownerSignal)
  const permissions = createPermissionActions(socketPath, ownerSignal,
    cacheDirectory && join(cacheDirectory, 'web-permissions.json'), submit, models.directory)
  const titles = createThreadTitles(socketPath, ownerSignal, submit, cacheDirectory, dshTitles)
  const historyPreferences = createHistoryPreferences(cacheDirectory)
  const predictions = createComposerPredictions(socketPath, ownerSignal, cacheDirectory)
  const scheduleTitle = (thread, clientUserMessageId, startedTurnId, steered) => {
    predictions.trackThread(thread?.id, 'active')
    return titles.schedule(thread, clientUserMessageId, startedTurnId, steered)
  }
  const submitFirst = createFirstSubmission(socketPath, submit, permissions, openProject, models, onDraftAccepted)
  const readDraftPlanMode = threadId => planModeOf(permissions.readDraftSettings(threadId))
  const enablePlan = (threadId, signal) => selectPlanMode(socketPath, signal, threadId, 'plan', false, permissions.observeDraftSettings, models.directory)
  const prompts = createPromptActions(socketPath, permissions, enablePlan, steers, scheduleTitle, models, titles.schedule)
  const { watchCompact, ...commands } = createCommandActionRoute(socketPath, ownerSignal, submit, permissions, submitFirst,
    models, steers, files?.resolve, prompts, available)
  const route = (path, read) => ({
    path: `/api/codex/${path}`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        return json(await read(new URL(request.url).searchParams, request.signal))
      } catch (error) {
        if (error instanceof CodexRpcError) {
          return json({ error: error.message }, error.code === -32602 ? 400 : 502)
        }
        return json({ error: '无法读取 Codex。请检查当前环境的共享 App Server 是否正在运行。' }, 503)
      }
    },
  })
  const native = (method, parameters) => (query, signal) => readCodex(method, parameters(query), socketPath, signal)

  return [
    ...(files ? [files.upload, files.download] : []),
    createSkillsRoute(socketPath, ownerSignal),
    ...createCodexPluginRoutes(socketPath, ownerSignal),
    ...createCodexMcpRoutes(socketPath, ownerSignal),
    ...createWorktreeRoutes(socketPath, ownerSignal, submit, models.directory),
    createProjectActionRoute(socketPath, ownerSignal, submit, openProject, models.directory),
    permissions.catalogRoute,
    permissions.actionRoute,
    createModelDefaultRoute(socketPath, ownerSignal, models),
    titles.route,
    titles.modelsRoute,
    createAuxiliaryStructuredRoute(socketPath, ownerSignal),
    historyPreferences.route,
    predictions.settingsRoute,
    predictions.cacheRoute,
    predictions.route,
    createThreadActionRoute(socketPath, ownerSignal, submit, backgroundTerminals, permissions, titles, models),
    commands,
    createConversationActionRoute(socketPath, ownerSignal, submit, permissions, openProject, enablePlan, steers,
      files?.resolve, submitFirst, scheduleTitle, models, prompts),
    questions.route,
    questions.approvalRoute,
    questions.mcpRoute,
    createAsyncQuestionActionRoute(socketPath, ownerSignal, submit, steers, models),
    createImageViewRoute(imageViews),
    createWatchRoute(socketPath, ownerSignal, questions, backgroundTerminals, readDraftPlanMode, steers, historyPreferences.get,
      titles.watchHistory, models, imageViews, watchCompact, inputs, predictions.watch),
    createOlderHistoryRoute(socketPath, ownerSignal, historyPreferences.get),
    route('history-items', (query, signal) => {
      const itemIds = query.getAll('itemId')
      if (itemIds.length > 100 || itemIds.some(id => !id)) throw new CodexRpcError({ code: -32602, message: '原生条目 ID 无效。' })
      const sortDirection = query.get('sortDirection') === 'desc' ? 'desc' : 'asc'
      const beforeItem = query.get('beforeItem')
      const cursor = query.get('cursor') || (sortDirection === 'desc' && beforeItem ? { type: 'item', itemId: beforeItem } : null)
      return readTurnDetails(socketPath, signal, requiredParam(query, 'threadId', '缺少 Codex 线程 ID。'),
        requiredParam(query, 'turnId', '缺少 Codex 轮次 ID。'), cursor, itemIds, sortDirection)
    }),
    route('catalog', query => readCatalog(query.get('complete') === '1', query.get('fresh') === '1')),
    route('archived', async (_, signal) => {
      const result = await readArchivedCatalog(socketPath, signal)
      inputs?.()?.warm(result.threads, true)
      return result
    }),
    route('children', (query, signal) => {
      const threadId = requiredParam(query, 'threadId', '缺少 Codex 线程 ID。')
      return withCodexReader(socketPath, signal, request => readChildThreads(request, threadId, query.get('archived') === '1'))
    }),
    route('thread-summary', (query, signal) => {
      const threadId = requiredParam(query, 'threadId', '缺少 Codex 线程 ID。')
      return withCodexReader(socketPath, signal, async request => {
        if (query.get('latestTurn') !== '1') return readThreadSummary(request, threadId)
        // 任务状态只需要最后一轮的身份与终态，避免传输历史正文和工具输出。
        const [summary, turn] = await Promise.all([
          readThreadSummary(request, threadId), readLatestTurn(request, threadId, 'summary'),
        ])
        return { ...summary, latestTurn: turn && { id: turn.id, status: turn.status, failed: !!turn.error } }
      })
    }),
    route('models', async (query, signal) => {
      const cwd = query.get('cwd')
      if (cwd !== null && !isAbsolute(cwd)) throw new CodexRpcError({ code: -32602, message: '请选择有效的工作目录。' })
      const catalog = await withCodexReader(socketPath, signal, rpc => readModelCatalog(rpc, cwd))
      const selection = cwd && await models.get()
      if (!selection) return catalog
      return { ...catalog, default: withModelDefault(catalog.default, selection) }
    }),
    route('thread-info', (query, signal) => {
      const threadId = requiredParam(query, 'threadId', '缺少 Codex 线程 ID。')
      const view = query.get('view')
      return withCodexReader(socketPath, signal, async request => {
        if (view === 'plan') return { modes: await readPlanModes(request), mode: readDraftPlanMode(threadId) }
        if (view === 'goal') {
          try {
            return await request('thread/goal/get', { threadId })
          } catch (error) {
            if (error.code === -32600 && error.message.startsWith('thread not found:') && await isArchived(request, threadId)) {
              return { goal: null, goalRequiresUnarchive: true }
            }
            unavailable(error)
            return { goal: null, goalAvailable: false }
          }
        }
        const [reading, goalResult] = await Promise.all([
          request('thread/read', { threadId }),
          !view ? request('thread/goal/get', { threadId }).catch(unavailable) : undefined,
        ])
        const thread = reading?.thread
        const terminals = !view || view === 'ps'
          ? await readThreadTerminals(request, threadId, thread?.status?.type)
          : undefined
        return { model: thread?.model, reasoningEffort: thread?.reasoningEffort, goal: goalResult?.goal ?? null, terminals }
      })
    }),
    route('projects', (query, signal) => readProjectPage(
      (method, params) => readCodex(method, params, socketPath, signal),
      { limit: 60, ...optionalParams(query, ['cursor']) },
    )),
    route('threads', native('thread/list', query => ({
      limit: 60,
      sortKey: 'updated_at',
      modelProviders: [],
      ...optionalParams(query, ['cwd', 'cursor', 'projectId']),
    }))),
    route('search', async (query, signal) => {
      const params = threadSearchParams(requiredParam(query, 'searchTerm', '缺少搜索内容。'), 20,
        query.get('includeExec') === '1', query.get('archived') === '1', query.get('cursor') ?? undefined)
      const page = await readCodex('thread/search', params, socketPath, signal)
      const workspacePaths = await resolveWorkspacePaths(page.data.map(({ thread }) => thread.cwd))
      return { ...page, workspacePaths }
    }),
    {
      path: '/api/codex/search-inputs', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        if (!isJsonRequest(request)) return json({ error: '需要 JSON 查询。' }, 415)
        const body = await readJsonBody(request) ?? {}
        const { query, sessionIds, archived, includeExec, cursor } = body
        if (typeof query !== 'string' || !query.trim() || !Array.isArray(sessionIds)) {
          return json({ error: '缺少搜索内容或会话范围。' }, 400)
        }
        const signal = requestSignal(request, ownerSignal)
        const indexed = inputs?.()
        if (indexed && body.stream === true) return inputResponse(indexed.search(body, signal), signal, body.replies)
        const params = threadSearchParams(query.trim(), 100, includeExec, archived, cursor)
        try {
          return json(await withCodexReader(socketPath, signal,
            rpc => searchUserInputs(rpc, params, new Set(sessionIds), signal), 60_000))
        } catch {
          return json({ error: '无法搜索 Codex 用户输入。' }, 503)
        }
      },
    },
    route('search-occurrences', native('thread/searchOccurrences', query => ({
      threadId: requiredParam(query, 'threadId', '缺少 Codex 线程 ID。'),
      searchTerm: requiredParam(query, 'searchTerm', '缺少搜索内容。'),
      limit: 20,
      ...optionalParams(query, ['cursor']),
    }))),
    route('thread-references', (query, signal) => withCodexReader(socketPath, signal, rpc =>
      readThreadReferenceCandidates(rpc, query.get('threadId'), query.get('cwd'), query.get('query') ?? ''))),
    route('turns', async (query, signal) => {
      const threadId = requiredParam(query, 'threadId', '缺少 Codex 线程 ID。')
      if (query.get('opening') === '1') {
        const [page, titleUpdates] = await Promise.all([
          readOpeningFallback(socketPath, signal, threadId, historyPreferences.get, models),
          titles.readHistory(threadId).catch(() => []),
        ])
        return titleUpdates.length ? { ...page, titleUpdates } : page
      }
      return withCodexReader(socketPath, signal, request => readThreadTurns(request, {
        threadId,
        limit: 25,
        sortDirection: 'desc',
        itemsView: 'full',
        ...optionalParams(query, ['cursor']),
      }))
    }),
  ]
}
