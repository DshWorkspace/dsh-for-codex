import { observeComposer } from './composer.js'

// 只有创建本页的 DSH 父窗口可以交付通道。每次侧栏切换都重新绑定，旧端口不能操作下一个输入框。
const host = new URLSearchParams(location.search).get('dshParent')
const address = host && URL.canParse(host) && new URL(host)
if (parent !== window && address && address.origin === host && /^https?:$/.test(address.protocol)
  && ['127.0.0.1', 'localhost'].includes(address.hostname)) {
  let release
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== host || event.data?.type !== 'dsh-agy-bind') return
    const port = event.ports[0]
    const { path } = event.data
    if (!port || path !== location.pathname) return
    release?.()
    const active = () => release === close && path === location.pathname
    const send = (type, text) => { if (active()) port.postMessage({ type, text }) }
    release = close
    const composer = observeComposer(active, send)
    port.onmessage = async ({ data }) => {
      if (data?.type === 'release') return close()
      if (!active()) return
      if (data?.type === 'restore' && typeof data.text === 'string') {
        send(await composer.restore(data.text) ? 'restored' : 'conflict', data.text)
      }
    }
    function close() {
      if (release !== close) return
      release = undefined
      port.close()
      composer.close()
    }
  })
  parent.postMessage({ type: 'dsh-agy-ready' }, host)
}
