import { observeComposer } from './composer.js'
import { bindFilePanel, restoreOverview } from './panel.js'

// 扩展布局使用内存路由。OpenConversation 切换后，浏览器地址仍是首次加载的会话。
// 与官方 GetUrl、OnDidChangeUrl 使用同一条路径，普通浏览器路由沿用页面地址。
function currentPath() {
  return window.__TSR_ROUTER__?.state?.location?.pathname ?? location.pathname
}

// 只有创建本页的 DSH 父窗口可以交付通道。每次侧栏切换都重新绑定，旧端口不能操作下一个输入框。
const host = new URLSearchParams(location.search).get('dshParent')
const address = host && URL.canParse(host) && new URL(host)
if (parent !== window && address && address.origin === host && /^https?:$/.test(address.protocol)
  && ['127.0.0.1', 'localhost'].includes(address.hostname)) {
  restoreOverview()
  let release
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== host || event.data?.type !== 'dsh-agy-bind') return
    const port = event.ports[0]
    const { path } = event.data
    if (!port || path !== currentPath()) return
    release?.()
    const active = id => release === close && path === currentPath() && (!id || path === '/c/' + id)
    const send = (type, text) => { if (active()) port.postMessage({ type, text }) }
    release = close
    // 已打开的旧版 DSH 可能还只支持草稿，此时仍让 agy 自己打开文件。
    const releasePanel = bindFilePanel(active, event.data.openFile &&
      ((path, line) => port.postMessage({ type: 'openFile', path, line })))
    const composer = observeComposer(active, send)
    let usage, latestUsage
    port.onmessage = async ({ data }) => {
      if (data?.type === 'release') return close()
      if (!active()) return
      if (data?.type === 'usage') {
        latestUsage = data
        // 重装时旧代理可能还不提供这个模块。用量不可用不能中断草稿与文件通道。
        if (!usage && data.steps.length) {
          const module = await import('./usage.js').catch(() => undefined)
          if (!module || !active() || latestUsage !== data) return
          usage ??= module.bindUsage(active, (step, rect) => {
            if (active()) port.postMessage(step == null ? { type: 'usage-dismiss' } : { type: 'usage', step, rect })
          })
        }
        return usage?.update(data)
      }
      if (data?.type === 'restore' && typeof data.text === 'string') {
        send(await composer.restore(data.text) ? 'restored' : 'conflict', data.text)
      }
    }
    function close() {
      if (release !== close) return
      release = undefined
      port.close()
      usage?.close()
      releasePanel()
      composer.close()
    }
  })
  parent.postMessage({ type: 'dsh-agy-ready' }, host)
}
