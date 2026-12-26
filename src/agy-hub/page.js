import { bindSidebar, sidebarStore, watchSidebarTimes } from './sidebar.js'

const start = '/_dsh/agy/start'
const storageKey = 'agy-hub.directory'
const post = (path, key, signal) => fetch(path, {
  method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  headers: { 'X-Agy-Hub': key },
})

async function enter() {
  const key = location.hash.slice(1)
  history.replaceState(null, '', start)
  if (!key) {
    document.body.textContent = '启动链接缺少凭据，请从 agy-hub 终端复制完整链接，包括 # 后的内容。'
    return
  }
  const response = await post(start, key)
  if (response.status === 403) {
    document.body.textContent = '启动验证未通过，请使用当前 agy-hub 终端输出的完整链接。'
    return
  }
  if (!response.ok) throw new Error()
  const data = await response.json()
  try {
    if (data.key) sessionStorage.setItem(storageKey, data.key)
    else sessionStorage.removeItem(storageKey)
  } catch {
    // 阻止存储时仍允许使用完整官方页面。
    if (data.key) report(data.key)
  }
  location.replace(data.url)
}

function report(key) {
  void post('/_dsh/agy/unsupported', key).catch(() => {})
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function sync(key) {
  // 官方页面挂载前没有 Provider。登录和引导交给 agy，不操作任何登录控件。
  let store
  for (let attempt = 0; !store && attempt < 120; attempt++) {
    store = sidebarStore()
    if (!store) await delay(250)
  }
  if (!store) return report(key)
  const lifetime = new AbortController()
  const { signal } = lifetime
  watchSidebarTimes(store, signal)
  const sidebar = bindSidebar(store, () => /^\/c\/([\w-]+)/.exec(location.pathname)?.[1], () => {
    lifetime.abort()
    report(key)
  })
  try {
    while (!signal.aborted) {
      try {
        const response = await post('/_dsh/agy/directory', key, signal)
        if (response.status === 403) return
        if (response.ok) {
          // 旧连接完全退出后才读下一条流。每次重连都从服务端完整快照开始。
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
          let line = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done || signal.aborted) break
            const parts = (line + value).split('\n')
            line = parts.pop()
            for (const part of parts) if (part) sidebar.receive(JSON.parse(part))
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) return report(key)
      }
      if (!signal.aborted) await delay(1500)
    }
  } finally {
    lifetime.abort()
    sidebar.close()
  }
}

if (window === window.top) {
  if (location.pathname === start) {
    // 出错后在同一标签页粘贴完整链接只改变片段，浏览器不会重新执行页面脚本。
    const open = () => enter().catch(() => {
      document.body.textContent = '无法完成启动请求，请确认 agy-hub 仍在运行，然后重新打开终端给出的链接。'
    })
    window.addEventListener('hashchange', open)
    void open()
  } else {
    let key
    try { key = sessionStorage.getItem(storageKey) } catch {}
    if (key) void sync(key).catch(() => report(key))
  }
}
