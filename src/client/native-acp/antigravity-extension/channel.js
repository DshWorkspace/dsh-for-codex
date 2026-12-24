import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'

/** 每次导航只给已核对的 iframe 一个新端口。窗口复用时关闭旧端口，延迟消息不会落入下一会话。 */
export function connectAntigravityExtension(frame, origin, { drafts, openFile, usage }, signal) {
  let port, timer, path, unsubscribe
  function release() {
    clearTimeout(timer)
    unsubscribe?.()
    unsubscribe = undefined
    if (port) usage?.getSnapshot()?.dismiss?.()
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
        // 只传当前会话的可见摘要，逐次调用和账户快照留在 DSH。
        const current = value?.id === id && value
        port1.postMessage({ type: 'usage', label: value?.label, steps: current ? current.steps : [],
          ...(current?.readings && { readings: current.readings, selected: current.selected }) })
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
      if (data.type === 'usage' || data.type === 'usage-dismiss') {
        const value = usage?.getSnapshot()
        if (!id || value?.id !== id) return
        if (data.type === 'usage-dismiss') return value.dismiss?.()
        if (!value.steps.includes(data.step)) return
        const { left, right, top, bottom } = data.rect ?? {}
        if (![left, right, top, bottom].every(Number.isFinite) || right <= left || bottom <= top) return
        const bounds = frame.getBoundingClientRect()
        if (right <= 0 || bottom <= 0 || left >= bounds.width || top >= bounds.height) return
        value.open(data.step, { left: bounds.left + left, right: bounds.left + right,
          top: bounds.top + top, bottom: bounds.top + bottom })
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
