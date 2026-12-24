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
  let check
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
      case 'OnDidChangeUrl':
        check = undefined
        callbacks.navigate(payload.path)
        return {}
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
    if (data?.source !== 'antigravity-iframe' || data.type !== 'postmessage-rpc') return
    if (data.channel === 'agy-ext-antigravity-api' && data.rpcPath === outgoing + 'GetUrl'
      && check && data.requestId === check.id) {
      const { path, accept } = check
      check = undefined
      if (!data.error && data.payload?.path === path) accept()
      return
    }
    if (data.channel !== 'agy-ext-extension-api' || data.error != null
      || typeof data.rpcPath !== 'string' || !data.rpcPath.startsWith(incoming)) return
    const { channel, requestId, rpcPath } = data
    const payload = handle(rpcPath.slice(incoming.length), data.payload ?? {})
    send({ channel, requestId, rpcPath, ...(payload === undefined
      ? { error: true, errorVal: { code: 12, message: 'Unavailable in DSH' } } : { error: false, payload }) })
  }, { signal })
  return {
    open: id => request('OpenConversation', { cascadeId: id }),
    home: workspaceUri => request('NewConversation', { workspaceUri }),
    // 官方导航通知没有请求 ID。对会改变 DSH 选择的页内跳转，再向当前窗口核对内存路由。
    verify(path, accept) {
      check = { id: sequence + 1, path, accept }
      request('GetUrl', {})
    },
  }
}

// 窗口和导航属于 iframe，视图流、草稿端口及页面操作只属于当次选择。
const pages = new WeakMap()

/** 面板卸载或文档换代时一并撤销旧窗口的监听。 */
export function disposeAntigravityFrame(frame) {
  const page = pages.get(frame)
  if (!page) return
  pages.delete(frame)
  clearTimeout(page.navigation?.timer)
  page.owner.abort()
}

function createPage(frame, agentId, url, workspaceUri) {
  const owner = new AbortController()
  const page = { owner, url, workspaceUri }
  const bridge = installAntigravityBridge(frame, new URL(url).origin, preferences(agentId), {
    ready: () => page.visit?.ready(),
    extensionReady: () => page.visit?.extensionReady(),
    changed: rows => page.visit?.changed(rows),
    sent: id => page.visit?.sent(id),
    navigate(path) {
      const moving = page.navigation
      if (!moving) {
        // 后台若自行离开首页，核对实际路由后卸载，避免重连的隐藏页重新占用会话。
        if (page.discard && path !== '/') bridge.verify(path, () => page.discard?.())
        else page.visit?.navigate(path)
        return
      }
      if (path !== moving.path) return
      clearTimeout(moving.timer)
      page.navigation = undefined
      page.id = moving.id
      page.confirmed = true
      // 上一个请求可能早已被撤销。只让仍然选中的视图决定下一步。
      page.visit?.show()
    },
  }, owner.signal)
  page.bridge = bridge
  page.move = id => {
    page.confirmed = false
    const timer = setTimeout(() => {
      if (page.visit) return page.visit.load()
      disposeAntigravityFrame(frame)
      // 视图请求仍在等待 Host 时，也要让未退出的文档交还原生锁。
      frame.removeAttribute('src')
      page.discard?.()
    }, 5000)
    page.navigation = { id, path: id ? '/c/' + id : '/', timer }
    if (id) bridge.open(id)
    else bridge.home(workspaceUri)
  }
  pages.set(frame, page)
  return page
}

/** 只保留已经到达的历史页面。后台首页没有草稿身份，也不持有任何 DSH 会话视图。 */
export function parkAntigravityFrame(frame, discard) {
  const page = pages.get(frame)
  if (!page?.confirmed || !page.id) {
    disposeAntigravityFrame(frame)
    return discard()
  }
  page.discard = discard
  page.move()
}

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
  const bind = callbacks.drafts && connectAntigravityExtension(frame, target.origin, callbacks, signal)
  let page = pages.get(frame)
  let current = first
  let pending
  let onboarding = false
  function rememberPage() {
    const confirmed = page.confirmed
    page.id = current
    page.confirmed = true
    if (!confirmed) callbacks.ready(true)
  }
  function show() {
    if (page.navigation) return
    if (current !== page.id) return page.move(current)
    bind?.(current)
    callbacks.ready(true)
  }
  function load() {
    disposeAntigravityFrame(frame)
    callbacks.loading?.()
    page = createPage(frame, agentId, url, workspaceUri)
    page.visit = visit
    frame.src = target.href
  }
  signal.addEventListener('abort', () => {
    if (page.visit === visit) page.visit = undefined
  }, { once: true })
  const claim = async id => {
    if (signal.aborted || !id || current === id || pending === id || !/^[\w-]+$/u.test(id)) return
    page.confirmed = false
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
  const visit = {
    load, show,
    extensionReady() {
      if (page.initialized && !page.navigation) bind?.(current, true)
    },
    ready() {
      if (page.initialized) return
      page.initialized = true
      bind?.(current)
      // 引导页也需要可见，只有后续目标路由通知才能确认已读。
      callbacks.ready(false)
    },
    navigate(path) {
      if (!page.initialized) return
      if (path === '/onboarding') {
        onboarding = true
        page.confirmed = false
        return
      }
      if (path === '/' && onboarding && current) {
        onboarding = false
        page.move(current)
        return
      }
      const id = /^\/c\/([\w-]+)$/u.exec(path)?.[1]
      if (!id && path !== '/') return
      if (id === current) {
        if (pending) return
        rememberPage()
        bind?.(current, onboarding)
        onboarding = false
        return
      }
      // 初始首页可能晚于 OnAntigravityReady 到达。只有已交互的历史才允许新建草稿。
      if (current && !page.confirmed) return
      if (id && pending === id) return
      page.bridge.verify(path, () => {
        if (signal.aborted || page.visit !== visit || page.navigation) return
        if (id) return void claim(id)
        // 旧视图不再接收发送和编辑器通知，首页等草稿视图取得独立引用后再绑定。
        page.visit = undefined
        current = pending = undefined
        rememberPage()
        callbacks.draft(page.workspaceUri === workspaceUri)
      })
    },
    sent(id) { if (page.initialized && !page.navigation && !current) void claim(id) },
    changed(rows) {
      if (Array.isArray(rows)) callbacks.changed(rows)
    },
  }
  // 新建必须确认初始目录。历史会话可在同一 Hub 跨目录导航。
  if (page?.url !== url || (!page.confirmed && !page.navigation)) return load()
  if (!first && (page.id || page.navigation || page.workspaceUri !== workspaceUri)) return load()
  page.discard = undefined
  page.visit = visit
  show()
}
