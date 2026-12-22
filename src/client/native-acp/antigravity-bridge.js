import { isLocalSessionId } from '../../shared/local-session.js'
import { hubParent } from '../../shared/acp-presets.js'
import { readWorkspaceCache, writeWorkspaceCache, workspaceCacheKey } from '../native-dsh/workspace-cache.js'
import { connectAntigravityExtension } from './antigravity-extension/channel.js'
import { acpRequest, acpUrl } from './transport.js'

const api = '/gemini_coder.agent_ui_toolkit.iframe.'
const incoming = api + 'ExtensionApi/'
const outgoing = api + 'AntigravityApi/'
const storedKeys = new Set(['agy.onboarding.lastLoginUsername', 'agy.onboarding.lastLoginIsGcpTos',
  'agy.homeGreeting.next', 'projectsGroupBy', 'aux-pane-v2-session'])

// 官方存储只接受首启和界面偏好。文本草稿使用独立的页面通道，认证、按键和启动地址不落盘。
function preferences(agentId) {
  const key = workspaceCacheKey(globalThis.__DSH_CODEX_WEB_MODE__, 'agy-ui.' + agentId)
  let values = readWorkspaceCache(key) ?? {}
  return {
    read(keys) {
      return { items: Object.fromEntries(Object.entries(values)
        .filter(([k, v]) => storedKeys.has(k) && typeof v === 'string' && (!keys?.length || keys.includes(k)))) }
    },
    update({ items, keysToDelete }) {
      values = readWorkspaceCache(key) ?? values
      for (const [k, v] of Object.entries(items ?? {})) if (storedKeys.has(k) && typeof v === 'string') values[k] = v
      for (const k of keysToDelete ?? []) if (storedKeys.has(k)) delete values[k]
      writeWorkspaceCache(key, values)
      return {}
    },
  }
}

/** 使用官方扩展的窗口消息契约。只接受本次 iframe 的消息，不代理编辑器、终端和语言服务。 */
export function installAntigravityBridge(frame, origin, storage, callbacks, signal) {
  let sequence = 0
  const send = data => frame.contentWindow?.postMessage({
    source: 'antigravity-extension', type: 'postmessage-rpc', ...data,
  }, origin)
  function request(method, payload) {
    send({ channel: 'agy-ext-antigravity-api', requestId: ++sequence, rpcPath: outgoing + method, payload })
  }
  function handle(name, payload) {
    switch (name) {
      case 'StorageGetItems': return storage.read(payload.keys)
      case 'StorageUpdateItems': return storage.update(payload)
      case 'GetBrowserNotificationPermissionState': return { permission: 'denied' }
      case 'GetEditorState': return { otherDocuments: [] }
      case 'GetContextCategories': return { categories: [] }
      case 'GetHostMicStatus': return { available: false }
      case 'RequestAgentEditsState':
      case 'RequestDiffZonesState': return { states: [] }
      case 'OnAntigravityReady': callbacks.ready(); return {}
      case 'OnDidChangeUrl': callbacks.navigate(payload.path); return {}
      case 'OnDidStartConversation':
      case 'OnDidSendChatMessage': callbacks.sent(payload.cascadeId); return {}
      case 'OnDidChangeConversations': callbacks.changed(payload.conversations); return {}
      case 'OnDidChangeAuthStatus':
      case 'OnDidChangeTelemetrySetting':
      case 'OnKeyboardEvent':
      case 'OnMouseEvent':
      case 'OnWebviewFocused':
      case 'ReportFeedbackMetadata':
      case 'ClearBrowserNotifications': return {}
    }
  }
  window.addEventListener('message', event => {
    if (event.origin !== origin || event.source !== frame.contentWindow || !event.source) return
    const data = event.data
    if (data?.type === 'dsh-agy-ready') return callbacks.extensionReady?.()
    if (data?.source !== 'antigravity-iframe' || data.type !== 'postmessage-rpc'
      || data.channel !== 'agy-ext-extension-api' || data.error != null
      || typeof data.rpcPath !== 'string' || !data.rpcPath.startsWith(incoming)) return
    const { channel, requestId, rpcPath } = data
    const payload = handle(rpcPath.slice(incoming.length), data.payload ?? {})
    send({ channel, requestId, rpcPath, ...(payload === undefined
      ? { error: true, errorVal: { code: 12, message: 'Unavailable in DSH' } } : { error: false, payload }) })
  }, { signal })
  return id => request('OpenConversation', { cascadeId: id })
}

// 只在官方页面已经确认导航后才允许下次复用。切换中途再次点选，直接按最新目标加载。
const readyFrames = new WeakMap()

/** Hub 返回的 URL 只在当前页面使用。保持响应打开以便 Host 跟踪视图释放和进程退出。 */
export async function openAntigravityFrame(frame, source, info, theme, callbacks, signal) {
  const agentId = source.id
  const response = await fetch(acpUrl('hub', {}), {
    method: 'POST', cache: 'no-store', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId, sessionId: info.sessionId, cwd: info.cwd }),
  })
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    // 配置切换也会返回 409。只有当前目标的占用冲突才允许回到只读历史。
    if (failure?.code === 'antigravity/occupied') return callbacks.occupied()
    return callbacks.failed(failure?.error)
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let line = ''
  try {
    while (!line.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error()
      line += value
    }
    const entry = JSON.parse(line.split('\n', 1)[0])
    navigateFrame(frame, agentId, info.sessionId, theme, entry, callbacks, signal)
    while (!(await reader.read()).done) signal.throwIfAborted()
    if (!signal.aborted) callbacks.failed()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// 页面和视图的生命周期独立。每次选中都使用新视图，只有已经就绪的同一个 Hub 才能原页切换。
function navigateFrame(frame, agentId, sessionId, theme, { url, view, workspaceUri }, callbacks, signal) {
  const target = new URL(url)
  if (!hubParent(target) || target.protocol !== 'http:' || !target.port || !target.hash) throw new Error()
  const first = isLocalSessionId(sessionId) ? undefined : sessionId
  if (first) target.pathname = '/c/' + first
  // 1.6.1 的通用扩展视图缺少权限选择器，使用官方 VS Code 面板布局，宿主仍标为 DSH。
  target.search = new URLSearchParams({ extensionView: 'true', extensionVariant: 'vs-code', useWebSocket: 'true', platform: 'web',
    appName: 'DSH', hostTheme: theme, enableMicrophone: 'false', workspaceUri })
  signal.throwIfAborted()
  if (callbacks.drafts) target.searchParams.set('dshParent', location.origin)
  const bind = callbacks.drafts && connectAntigravityExtension(frame, target.origin, callbacks.drafts, signal)
  const previous = readyFrames.get(frame)
  readyFrames.delete(frame)
  // 官方新建按钮已经回到首页。跨工作区时必须重新传入草稿的 workspaceUri。
  const reuse = previous?.url === url && (first !== undefined || !previous.id && previous.workspaceUri === workspaceUri)
  let initialWorkspace = reuse ? previous.workspaceUri : workspaceUri
  let onboarding = false
  let current = first
  let pending
  let switching = reuse
  let initialized = reuse
  let fallback
  function rememberPage() {
    readyFrames.set(frame, { url, workspaceUri: initialWorkspace, id: current })
  }
  function arrived() {
    clearTimeout(fallback)
    switching = false
    rememberPage()
    bind?.(current)
    callbacks.ready()
  }
  function load() {
    switching = initialized = false
    initialWorkspace = workspaceUri
    frame.src = target.href
  }
  signal.addEventListener('abort', () => clearTimeout(fallback), { once: true })
  const claim = async id => {
    if (signal.aborted || !id || current === id || pending === id || !/^[\w-]+$/u.test(id)) return
    readyFrames.delete(frame)
    pending = id
    try {
      // 交接时只发标识。切走后仍让服务记录已启动的任务，但旧页面不能再改变选中项。
      const { session } = await acpRequest('hub', {}, undefined, { agentId, view, sessionId: id })
      if (!session || signal.aborted || pending !== id) return
      current = id
      rememberPage()
      callbacks.drafts?.adopt(session)
      callbacks.adopt(session)
      bind?.(current)
    } catch (error) {
      if (!signal.aborted && pending === id) callbacks.failed(error.message)
    } finally {
      if (pending === id) pending = undefined
    }
  }
  const open = installAntigravityBridge(frame, target.origin, preferences(agentId), {
    extensionReady() {
      if (initialized && !switching) bind?.(current, true)
    },
    ready() {
      if (initialized) return
      initialized = true
      bind?.(current)
      callbacks.ready()
    },
    navigate(path) {
      if (!initialized) return
      // OpenConversation 的调用回执不能证明导航成功。旧页面迟到的 URL 和发送事件不做交接。
      if (switching) {
        if (path === '/c/' + current) arrived()
        return
      }
      if (path === '/onboarding') {
        onboarding = true
        readyFrames.delete(frame)
      }
      if (path === '/') {
        // 首次引导会丢掉 /c/<id>。只恢复用户原来打开的目标，不重发任何输入。
        if (onboarding && current) open(current)
        else if (current) {
          current = pending = undefined
          // 先让 DSH 取得新建身份，不能把上一条会话的草稿填进已回到首页的编辑器。
          rememberPage()
          callbacks.draft()
          return
        }
        if (!current && !pending) {
          rememberPage()
          bind?.(current, onboarding)
        }
        onboarding = false
      }
      const id = /^\/c\/([\w-]+)$/u.exec(path)?.[1]
      if (id && id === current) {
        rememberPage()
        bind?.(current, onboarding)
        onboarding = false
      } else if (id) void claim(id)
    },
    sent(id) { if (initialized && !switching && !current) void claim(id) },
    changed(rows) {
      if (!Array.isArray(rows)) return
      callbacks.changed(rows)
    },
  }, signal)
  if (!reuse) load()
  else if (previous.id === first) arrived()
  else {
    // 版本变化或页面未响应时仅重载目标，不重发用户输入。
    fallback = setTimeout(load, 5000)
    open(first)
  }
}
