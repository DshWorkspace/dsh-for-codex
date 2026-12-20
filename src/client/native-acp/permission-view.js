/** 一个会话只占据一个输入区审批入口。各待处理选项仍留在 Agent 的原请求中。 */
export function observeAcpPermission(requests, sessionId, publish) {
  let key
  let remove
  function sync() {
    const pending = requests.getSnapshot()
    const next = (pending.find(item => !item.form?.readOnly) ?? pending[0])?.requestId
    if (next === key) return
    remove?.()
    key = next
    remove = key === undefined ? undefined : publish({ sessionId, kind: 'approval', key, acpPermission: true }, async () => {})
  }
  const unsubscribe = requests.subscribe(sync)
  sync()
  return () => {
    unsubscribe()
    remove?.()
  }
}
