// 只接入官方主编辑器。引用及建议节点有自己的含义，不能把它们的显示标签当作用户正文。
const box = '[data-testid="agent-input-box"]'
const selector = box + ' [data-lexical-editor="true"][contenteditable="true"]'

function plain(node) {
  if (node.type === 'text') return node.text
  if (node.type === 'linebreak') return '\n'
  if (node.type === 'tab') return '\t'
  if (!node.children) return ''
  return node.children.map(plain).join(node.type === 'root' || node.type === 'list' ? '\n' : '')
}

/** 订阅 Lexical 已提交的编辑状态，涵盖粘贴、撤销及输入法。切换或重建编辑器时只报告就绪。 */
export function observeComposer(active, send) {
  let field, editor, unsubscribe, timeout, check
  let last = ''
  let attempt, restoring, deleting
  const life = new AbortController()
  const options = { capture: true, signal: life.signal }
  const text = () => plain(editor.getEditorState().toJSON().root)
  function submit(keyboard = false) {
    const value = text()
    if (!value.trim() || attempt || editor.isComposing()) return
    attempt = { value, keyboard }
    send('submit', value)
  }
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-testid="send-button"]')
    if (button && !button.disabled && active() && field && field.closest(box)?.contains(button)) submit()
  }, options)
  // 页面重绘和路由切换也可能把编辑器清空。只有明确的删除意图才能清除用户保存的原稿。
  function deletingText(event) {
    if (!active() || !field?.contains(event.target)) return
    deleting = true
    setTimeout(() => { deleting = false }, 0)
  }
  document.addEventListener('cut', deletingText, options)
  document.addEventListener('beforeinput', event => {
    if (/^(delete|history)/.test(event.inputType)) deletingText(event)
  }, options)
  document.addEventListener('keydown', event => {
    if (event.key === 'Delete' || event.key === 'Backspace') deletingText(event)
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229
      && active() && field?.contains(event.target)) submit(true)
  }, options)

  function changed({ editorState, tags, dirtyElements, dirtyLeaves }) {
    if (!active() || !field.isConnected || !dirtyElements.size && !dirtyLeaves.size) return
    const value = plain(editorState.toJSON().root)
    if (restoring || tags.has('input-draft-sync')) {
      attempt = undefined
      last = value
      return
    }
    if (!value && !attempt && !deleting) {
      last = ''
      return
    }
    if (attempt) {
      // 用户可以把 Enter 配成换行。只能撤回可明确识别的换行，其他变化仍需历史核对。
      const before = attempt.value
      if (value === before) return
      if (attempt.keyboard && value.length === before.length + 1) {
        let at = 0
        while (at < before.length && value[at] === before[at]) at++
        if (value[at] === '\n' && value.slice(at + 1) === before.slice(at)) send('continued', before)
      }
      attempt = undefined
      last = value
      if (!value) return
    } else if (last === value) return
    last = value
    send('edit', value)
  }
  function locate() {
    check = undefined
    if (!active()) return
    const matches = document.querySelectorAll(selector)
    const next = matches.length === 1 && matches[0]
    if (field && field === next && editor === next.__lexicalEditor) return
    unsubscribe?.()
    unsubscribe = field = editor = undefined
    const instance = next?.__lexicalEditor
    if (!instance?.registerUpdateListener || !instance.getEditorState || !instance.isComposing) {
      timeout ??= setTimeout(() => send('unavailable'), 5000)
      return
    }
    clearTimeout(timeout)
    timeout = undefined
    field = next
    editor = instance
    last = text()
    attempt = undefined
    unsubscribe = editor.registerUpdateListener(changed)
    send('editor', last)
  }
  // 消息流会大量更新正文。只在输入框缺席或原节点离开时查询新编辑器。
  const observer = new MutationObserver(() => {
    if (!field?.isConnected || !field.matches(selector)) check ??= requestAnimationFrame(locate)
  })
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['contenteditable'] })
  check = requestAnimationFrame(locate)
  return {
    async restore(value) {
      if (!field?.isConnected || !active() || editor.isComposing()) return false
      try {
        const { root } = editor.getEditorState().toJSON()
        if (plain(root) === value) return true
        // 空白的显示文本也可能含有引用。只允许写入真正的空编辑器。
        if (root.children.some(row => row.type !== 'paragraph' || row.children.length)) return false
        // 通过官方编辑器自身的纯文本粘贴逻辑回填，不读取或替换系统剪贴板。
        restoring = true
        const input = field
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() })
        // Firefox 会为合成事件另建 DataTransfer，必须填入编辑器实际收到的对象。
        event.clipboardData.setData('text/plain', value)
        input.focus({ preventScroll: true })
        input.dispatchEvent(event)
        await Promise.resolve()
        return input === field && input.isConnected && active() && text() === value
      } catch { return false } finally { restoring = false }
    },
    close() {
      observer.disconnect()
      life.abort()
      clearTimeout(timeout)
      cancelAnimationFrame(check)
      unsubscribe?.()
    },
  }
}
