import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import { readWorktreeOptions, requireWorktreeDestination, resolveWorktreeCwd, validateWorktreeSelection } from '../git-worktrees.mjs'
import { grokRequest } from './extensions.mjs'
import { submitGrokFeedback } from './feedback.mjs'
import { manageGrokHost } from './grok/management.mjs'
import { liveTasks, manageTasks } from './managed-tasks.mjs'
import { AcpHostError } from './errors.mjs'

/** 只发布可用于当前会话的入口和任务状态，真实查询仍由当前连接执行。 */
export function acpManagement(capabilities = {}, log = [], attached = true, observedTasks = []) {
  const tasks = attached ? liveTasks(capabilities, log) : observedTasks
  if (attached && capabilities.antigravity) {
    for (const task of observedTasks) {
      if (!tasks.some(item => item.kind === task.kind && item.id === task.id)) tasks.push(task)
    }
  }
  return { grok: Boolean(capabilities.grok), attached, tasks }
}

function invalid() {
  throw new AcpHostError('此操作或目标不可用，请刷新后再试。', 409)
}

function pluginKey(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

// 市场 URL、运行参数、环境变量和第三方 setup 凭据均留在 Host，客户端只拿到可显示的字段。
async function pluginInventory(request, sessionId, catalog) {
  const source = catalog ? await request('marketplace/list', {}) : await request('plugins/list', { sessionId })
  const groups = catalog ? source.sources : [{ sourceName: 'Grok', plugins: source.plugins }]
  const entries = []
  const marketplaces = groups.map(group => {
    const plugins = []
    for (const item of group.plugins ?? []) {
      if (!item.name) continue
      if (catalog && ['installed', 'update_available'].includes(item.installStatus)) continue
      const id = catalog ? pluginKey(group.sourceUrlOrPath, item.relativePath, item.catalogPluginId, item.name)
        : pluginKey(item.id)
      const plugin = { id, remotePluginId: id, source: { type: 'remote' }, name: item.name,
        installed: !catalog, enabled: item.enabled !== false,
        interface: { shortDescription: item.description, capabilities: item.agentNames },
        skills: item.skillNames?.map(name => ({ name })), keywords: item.keywords }
      plugins.push(plugin)
      entries.push({ id, item, group, plugin })
    }
    return { name: group.sourceName, plugins }
  })
  const marketplaceLoadErrors = groups.filter(group => group.error)
    .map(({ sourceName }) => ({ marketplacePath: sourceName, message: 'Grok 无法读取此插件市场。' }))
  return { entries, value: { marketplaces, marketplaceLoadErrors } }
}

async function plugins(request, sessionId, input) {
  const { action, id } = input
  if (action === 'catalog' || action === 'installed') {
    return { [action]: (await pluginInventory(request, sessionId, action === 'catalog')).value }
  }
  let result
  if (action === 'reload') {
    result = await request('plugins/action', { sessionId, action: { type: 'reload' } })
  } else {
    if (!['install', 'uninstall', 'enable', 'disable'].includes(action)) invalid()
    // 只允许操作原生目录刚刚列出的条目，不能从网页传入外部仓库、安装路径或命令。
    const { entries } = await pluginInventory(request, sessionId, action === 'install')
    const entry = entries.find(item => item.id === id)
    if (!entry) invalid()
    const { group, item } = entry
    if (action === 'install') {
      if (!group.sourceUrlOrPath || item.relativePath == null) invalid()
      result = await request('marketplace/action', { sessionId, action: {
        type: 'install', source_url_or_path: group.sourceUrlOrPath, plugin_relative_path: item.relativePath,
        ...(item.catalogPluginId && { catalog_plugin_id: item.catalogPluginId }),
      } })
    } else {
      if (!item.id) invalid()
      result = await request('plugins/action', { sessionId, action: {
        type: action, plugin_id: item.id, ...(action === 'uninstall' && { confirmed: true }),
      } })
    }
  }
  if (result?.status !== 'success') throw new AcpHostError('Grok 未确认插件变更，请刷新目录后检查。', 409)
  return { requiresReload: result.requiresReload, requiresRestart: result.requiresRestart }
}

async function mcp(request, sessionId, input) {
  const { action, name, tool, enabled } = input
  const [list, auth] = await Promise.all([
    request('mcp/list', { sessionId, cache: action !== 'reload' }),
    request('mcp/auth_status', { session_id: sessionId }).catch(() => null),
  ])
  const servers = list.servers.map(({ name, session }) => {
    const requiresAuth = session?.authRequired || auth?.servers?.some(item => item.server_name === name && item.status === 'needs_auth')
    const runtimeStatus = session?.enabled === false ? 'disabled' : requiresAuth ? 'authenticationRequired'
      : { ready: 'connected', initializing: 'starting', unavailable: 'failed' }[session?.status]
    return { name, runtimeStatus, authStatus: requiresAuth ? 'notLoggedIn' : 'unknown',
      enabled: session?.blockedReason ? undefined : session?.enabled,
      tools: (session?.tools ?? []).map(({ name, description, enabled }) => ({ name, description, enabled })) }
  })
  if (action === 'list' || action === 'reload') return { servers }
  const server = servers.find(entry => entry.name === name)
  if (!server || typeof server.enabled !== 'boolean') invalid()
  // Grok 的目录使用 camelCase，授权和启停请求则采用 snake_case。
  const target = { session_id: sessionId, server_name: name }
  if (action === 'login' && server.authStatus === 'notLoggedIn') {
    const response = await request('mcp/auth_trigger', target)
    if (response.status !== 'authenticated') throw new AcpHostError(response.status === 'setup_required'
      ? '请先在 Grok 中配置此 MCP 服务。' : 'Grok 未确认 MCP 授权成功。', 409)
    return { state: 'success' }
  }
  if (action !== 'toggle' || typeof enabled !== 'boolean') invalid()
  if (tool != null && !server.tools.some(item => item.name === tool)) invalid()
  const response = tool == null ? await request('mcp/toggle', { ...target, enabled })
    : await request('mcp/toggle_tool', { ...target, tool_name: tool, enabled })
  if (response?.ok !== true) invalid()
  return { accepted: true }
}

async function worktrees(request, cwd, input, signal) {
  const options = await readWorktreeOptions(cwd, signal)
  if (!options) return { options: null }
  if (!input.selection) {
    // 原生清单包含 Grok 管理的工作树，Git 清单还包含用户自行创建的检出。
    if (!request) return { options }
    const native = await request('git/worktree/list', { repo: cwd }).catch(() => undefined)
    const trees = Array.isArray(native) ? native : native?.worktrees ?? []
    const names = new Map(trees.map(item => [item.path ?? item.worktreePath ?? item.worktree_path, item.label]))
    for (const tree of options.worktrees) tree.branchLabel ??= names.get(tree.path)
    return { options }
  }
  const selection = validateWorktreeSelection(input.selection)
  if (selection.kind === 'existing') {
    return { cwd: await requireWorktreeDestination(cwd, selection.path, signal) }
  }
  if (!request) return { cwd: await resolveWorktreeCwd(cwd, selection, signal) }
  if (!options.branches.some(branch => branch.ref === selection.baseRef)) invalid()
  const result = await request('git/worktree/create_from_worktree_sync', {
    sourceWorktreePath: cwd, newSessionId: selection.id, gitRef: selection.baseRef, copyMode: 'clean',
  })
  if (!result.worktreePath) invalid()
  const path = result.sourceGitRoot ? join(result.worktreePath, relative(result.sourceGitRoot, cwd)) : result.worktreePath
  return { cwd: await requireWorktreeDestination(cwd, path, signal) }
}

/** 会话、目录、协议方法和管理对象的定位均由 Host 决定；不转发任意扩展参数。 */
export async function manageAcpSession(record, input, signal) {
  const { info: { sessionId, cwd }, transport, capabilities } = record
  signal?.throwIfAborted()
  if (capabilities.agentHost && record.nativeSession && input?.operation !== 'worktrees') return manageGrokHost(record, input, signal)
  if (capabilities.opencode && input?.operation === 'compact' && record.nativeSession) {
    await record.nativeSession.compact()
    return { accepted: true }
  }
  if (['tasks', 'inspect', 'message', 'stop'].includes(input?.operation)) return manageTasks(record, input, signal)
  const request = (method, params) => grokRequest(transport, method, params, signal)
  if (input?.operation === 'worktrees') return worktrees(capabilities.grok ? request : undefined, cwd, input, signal)
  if (!capabilities.grok) invalid()
  switch (input?.operation) {
    case 'feedback': return submitGrokFeedback(record, input, signal)
    case 'skills': {
      const { skills } = await request('skills/list', { sessionId, cwd })
      return { skills: skills.filter(skill => skill.enabled !== false && (skill.userInvocable ?? skill.user_invocable) !== false)
        .map(skill => ({ name: skill.invocableAs || skill.name, label: skill.displayName ?? skill.display_name,
          description: skill.shortDescription || skill.short_description || skill.description })) }
    }
    case 'plugins':
      if (!['installed', 'catalog'].includes(input.action) && record.snapshot.acpManagement?.attached === false) invalid()
      return plugins(request, sessionId, input)
    case 'mcp': return mcp(request, sessionId, input)
    default: invalid()
  }
}
