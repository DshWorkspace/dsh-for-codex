import { IconApiOutlineMedium, IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { nativeSessionCwd } from '../native-dsh/catalog.js'
import { installCapabilityStyles } from '../native-dsh/codex-capabilities.jsx'
import { McpInventory, mcpLabels } from '../native-dsh/codex-mcp-settings.jsx'
import { PluginSettings, pluginLabels } from '../native-dsh/codex-plugin-settings.jsx'
import { installSkillSource } from '../native-dsh/skills.js'
import { SwitchDirectory, WorktreePicker, worktreeLabels } from '../native-dsh/worktree.jsx'
import { installGrokFeedback } from './feedback.js'
import { installManagedTasks } from './managed-tasks.jsx'

const worktreeLocale = 'acp.worktrees'
const pluginLocale = 'acp.plugins'
const mcpLocale = 'acp.mcp'
const labels = {
  zh: { ...pluginLabels.zh, title: 'Grok 插件', empty: 'Grok 当前未返回插件。', reload: '重新加载插件',
    'confirm.install': '使用 Grok 安装 {name}？', 'confirm.uninstall': '从 Grok 卸载 {name} 所在仓库及其插件？',
    readOnly: '当前仅查看历史，可浏览插件目录。连接原生会话后可管理插件。', unavailable: 'Grok 当前未开放此操作。' },
  en: { ...pluginLabels.en, title: 'Grok Plugins', empty: 'Grok returned no plugins.', reload: 'Reload plugins',
    'confirm.install': 'Install {name} with Grok?', 'confirm.uninstall': 'Uninstall the repository containing {name} and its plugins from Grok?',
    readOnly: 'The plugin catalog is read-only until the session is connected.', unavailable: 'This action is currently unavailable in Grok.' },
}
const servers = {
  zh: { ...mcpLabels.zh, title: 'Grok MCP', empty: 'Grok 当前未返回 MCP 服务。', enable: '启用', disable: '停用',
    connect: '连接并查看', connectHelp: '查看 MCP 服务需要连接 Grok 会话。',
    pending: '请在运行 Grok 的设备上完成授权。', success: 'Grok 已确认授权。', failed: 'Grok 授权失败。' },
  en: { ...mcpLabels.en, title: 'Grok MCP', empty: 'Grok returned no MCP servers.', enable: 'Enable', disable: 'Disable',
    connect: 'Connect and view', connectHelp: 'Connect to this Grok session to view its MCP servers.',
    pending: 'Complete authorization on the device running Grok.', success: 'Grok confirmed authorization.', failed: 'Grok authorization failed.' },
}

async function skills(sessions, sessionId, signal) {
  const session = sessions.binding(sessionId)?.session
  if (!session) return []
  const { commands = [], acpManagement } = session.getSnapshot()
  // 命令目录已处理技能别名和重名。未提供技能元数据的 Grok 版本再读取当前目录的技能。
  const published = commands.filter(command => command.skill)
  if (published.length || !(acpManagement?.grok || acpManagement?.agentHost)) return published
  return (await session.manage({ operation: 'skills' }, signal)).skills
}

/** 设置项随当前会话注册和释放，切换来源后不沿用前一个会话的查询或授权状态。 */
function registerSettings(scope, session) {
  const cache = { inventory: new Map(), detail: new Map(), apps: new Map() }
  async function read(page, params, signal) {
    if (page === 'mcp') return session.manage({ operation: 'mcp', action: 'list' }, signal)
    if (page === 'mcp-login') return session.manage({ operation: 'mcp', action: 'login-status', attemptId: params.attemptId }, signal)
    if (page === 'plugin') {
      for (const { value } of cache.inventory.values()) {
        const { marketplaces } = value.installed ?? value.catalog
        for (const market of marketplaces) {
          const plugin = market.plugins.find(item => item.id === params.pluginName)
          if (plugin) return { plugin: { summary: plugin, skills: plugin.skills } }
        }
      }
      return {}
    }
    return session.manage({ operation: 'plugins', action: params.part }, signal)
  }
  function write(page, params) {
    if (page === 'mcp') return session.manage({ operation: 'mcp', action: params.action, name: params.name, tool: params.tool, enabled: params.enabled })
    return session.manage({ operation: 'plugins', action: params.action, id: params.pluginId ?? params.pluginName })
  }
  const attached = () => session.getSnapshot().acpManagement?.attached === true
  const useAttached = () => useSyncExternalStore(session.subscribe, attached, attached)
  const entries = [
    ['acp-plugins', pluginLocale, IconPluginPinwheelOutlineRegular,
      ({ t }) => <PluginSettings key={session.sessionId} {...{ t, cache, read, write }} reload readOnly={!useAttached()} />],
    ['acp-mcp', mcpLocale, IconApiOutlineMedium,
      ({ t }) => <McpInventory key={session.sessionId} threadId={session.sessionId} {...{ t, read, write }} canToggle defer={!useAttached()} />],
  ]
  if (session.getSnapshot().acpManagement?.agentHost) entries.shift()
  const stops = entries.flatMap(([id, locale, Icon, component], index) => {
    const t = scope.locale.bind(locale)
    const name = 'settings.section'
    const icon = 'settings.section.icon'
    return [
      scope.slots.inject(name, () => scope.slots.register({ name, id, order: 82 + index, label: () => t('title'), locale }, component)),
      scope.slots.inject(icon, () => scope.slots.register({ name: icon, id }, ({ size }) => <Icon size={size} />)),
    ]
  })
  return () => stops.forEach(stop => stop())
}

function watchSettings(scope, ownsSession) {
  const { selection } = scope.uiWorkspace
  let session
  let unsubscribe
  let remove
  function update() {
    const current = session?.getSnapshot()
    if (current?.openState === 'loading') return
    const enabled = (current?.acpManagement?.grok || current?.acpManagement?.agentHost) && current.openState === 'open'
    if (enabled && !remove) remove = registerSettings(scope, session)
    if (!enabled && remove) { remove(); remove = undefined }
  }
  function select() {
    const id = selection.getSnapshot()?.sessionId
    const next = id && ownsSession(id) ? scope.sessions.binding(id)?.session : undefined
    if (session === next) return
    unsubscribe?.()
    remove?.()
    remove = undefined
    session = next
    unsubscribe = session?.subscribe(update)
    update()
  }
  const stops = [selection.subscribe(select), scope.sessions.list.subscribe(select)]
  select()
  return () => { stops.forEach(stop => stop()); unsubscribe?.(); remove?.() }
}

function Worktrees({ session, scope, useSession, useSessions, t }) {
  const [choice, choose] = useState()
  const destination = useRef()
  const id = session.sessionId
  const cwd = useSessions(state => nativeSessionCwd(state.byId[id]))
  const visible = useSession(state => state.acpManagement && state.openState === 'open')
  const load = useCallback(async signal => (await session.manage({ operation: 'worktrees' }, signal)).options, [session])
  if (!visible || !cwd) return null
  async function openDirectory() {
    // ACP 未规定原会话任意换目录的操作。确认后在目标目录打开同来源的会话，保留当前对话和草稿。
    if (destination.current?.id !== choice.id) {
      const result = await session.manage({ operation: 'worktrees', selection: choice })
      if (!result.cwd) throw new Error(t('noRepository'))
      destination.current = { id: choice.id, cwd: result.cwd }
    }
    const target = await scope.sessions.create({ sessionId: id, cwd: destination.current.cwd })
    scope.uiWorkspace.openSession(target)
  }
  return <>
    <WorktreePicker thread={{ id, cwd }} draft setDraft={choose} {...{ load, t }} />
    {choice && <SwitchDirectory openDirectory={openDirectory} shownPath={choice.path || choice.branchLabel}
      name={t(choice.kind)} close={() => choose()} t={t} />}
  </>
}

/** 只将 ACP 能力装入已绑定的会话，聚合和独立来源共享相同入口。 */
export function installAcpManagement(ctx, ownsSession) {
  // OpenCode 能在正文中绑定多个技能，保留 $ 标记，避免把普通绝对路径解释成技能。
  installSkillSource(ctx, 'acp-skill', ownsSession, skills, (sessions, id) =>
    sessions.binding(id)?.session.getSnapshot().acpCapabilities?.opencode ? '$' : '/')
  installManagedTasks(ctx, ownsSession)
  installGrokFeedback(ctx, ownsSession)
  if (globalThis.__DSH_CODEX_WEB_MODE__?.mode !== 'aggregate') installCapabilityStyles(ctx)
  ctx.effect(() => ctx.locale.register(pluginLocale, labels))
  ctx.effect(() => ctx.locale.register(mcpLocale, servers))
  ctx.effect(() => ctx.locale.register(worktreeLocale, {
    zh: { ...worktreeLabels.zh, local: '工作目录', switch: '在目标工作树打开会话', select: '打开会话' },
    en: { ...worktreeLabels.en, local: 'Working directory', switch: 'Open a session in the worktree', select: 'Open session' },
  }))
  ctx.inject(['sessions', 'uiWorkspace'], scope => {
    scope.effect(() => watchSettings(scope, ownsSession))
    const name = 'conversation.input.left'
    scope.slots.inject(name, () => scope.slots.register({ name, id: 'acp-worktrees', order: 30, locale: worktreeLocale,
      inject: id => ({ managedSession: ownsSession(id) ? scope.sessions.binding(id)?.session : undefined }),
    }, props => props.managedSession
      ? <Worktrees key={props.managedSession.sessionId} session={props.managedSession} scope={scope} {...props} /> : null))
  })
}
