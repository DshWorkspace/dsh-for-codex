import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'

/** 每次导航只给已核对的 iframe 一个新端口。窗口复用时关闭旧端口，延迟消息不会落入下一会话。 */
export function connectAntigravityExtension(frame, origin, { drafts, openFile, usage }, signal) {
  let port, timer, path, unsubscribe
  function release() {
    clearTimeout(timer)
    unsubscribe?.()
    unsubscribe = undefined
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
    if (usage && id) {
      const sync = () => {
        const value = usage.getSnapshot()
        port1.postMessage({ type: 'usage', label: value?.label, steps: value?.id === id ? value.steps : [] })
      }
      unsubscribe = usage.subscribe(sync)
      sync()
    }
    function failed() {
      if (port === port1) drafts.disconnect(true)
    }
    timer = setTimeout(failed, 7000)
    port1.onmessage = ({ data }) => {
      if (port !== port1 || !data) return
      if (data.type === 'usage') {
        const value = usage?.getSnapshot()
        if (id && value?.id === id && value.steps.includes(data.step)) value.open(data.step)
        return
      }
      if (data.type === 'openFile') {
        // 会话和资源类型由父页面指定。端口不接受网址、网络共享路径或文件读取请求。
        const { path, line } = data
        if (typeof path === 'string' && isAbsoluteWorkspacePath(path) && !/^[/\\]{2}|\0/.test(path)) {
          openFile?.(path, Number.isSafeInteger(line) && line > 0 ? line : undefined)
        }
        return
      }
      if (data.type === 'editor' || data.type === 'restored' || data.type === 'conflict') clearTimeout(timer)
      drafts.receive(data, text => {
        clearTimeout(timer)
        timer = setTimeout(failed, 3000)
        port1.postMessage({ type: 'restore', text })
      })
    }
    frame.contentWindow.postMessage({ type: 'dsh-agy-bind', path, openFile: !!openFile }, origin, [port2])
  }
}
