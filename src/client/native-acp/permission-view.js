/** 一个会话只占据一个输入区审批入口。各待处理选项仍留在 Agent 的原请求中。 */
export function observeAcpPermission(requests, sessionId, publish) {
  let key
  let remove
  function sync() {
    const pending = requests.getSnapshot()
    // 先显示可完整处理的请求，只有原生端提示时优先提供影响范围最小的操作。
    const next = (pending.find(item => !item.form?.readOnly) ?? pending.find(item => item.form.canDecline)
      ?? pending.find(item => item.form.canStop) ?? pending[0])?.requestId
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
