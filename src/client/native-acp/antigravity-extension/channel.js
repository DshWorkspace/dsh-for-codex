/** 每次导航只给已核对的 iframe 一个新端口。窗口复用时关闭旧端口，延迟消息不会落入下一份草稿。 */
export function connectAntigravityExtension(frame, origin, drafts, signal) {
  let port, timer, path
  function release() {
    clearTimeout(timer)
    port?.postMessage({ type: 'release' })
    port?.close()
    port = path = undefined
    drafts.disconnect()
  }
  signal.addEventListener('abort', release, { once: true })
  return function bind(id, reloaded = false) {
    const next = id ? '/c/' + id : '/'
    if (signal.aborted || path === next && !reloaded) return
    release()
    path = next
    const { port1, port2 } = new MessageChannel()
    port = port1
    function failed() {
      if (port === port1) drafts.disconnect(true)
    }
    timer = setTimeout(failed, 7000)
    port1.onmessage = ({ data }) => {
      if (port !== port1 || !data) return
      if (data.type === 'editor' || data.type === 'restored' || data.type === 'conflict') clearTimeout(timer)
      drafts.receive(data, text => {
        clearTimeout(timer)
        timer = setTimeout(failed, 3000)
        port1.postMessage({ type: 'restore', text })
      })
    }
    frame.contentWindow.postMessage({ type: 'dsh-agy-bind', path }, origin, [port2])
  }
}
