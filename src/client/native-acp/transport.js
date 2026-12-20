import { watchSubscription } from '../web-subscriptions.js'
import { compactTerminalOutputs } from '../../shared/acp-history.js'

export function acpUrl(path, parameters) {
  const url = new URL(`api/acp/${path}`, document.baseURI)
  url.search = new URLSearchParams(parameters)
  return url
}

/** 同一页面的目录和操作共享 DSH 的认证与文档根路径。 */
export async function acpRequest(path, parameters, signal, action) {
  const response = await fetch(acpUrl(path, parameters), {
    cache: 'no-store', signal, ...(path === 'hub' && action?.view && { keepalive: true }),
    ...(action && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action) }),
  })
  const data = await response.json().catch(() => null)
  if (response.ok && !data && action?.action === 'prompt') throw new TypeError('ACP 提交回执未完整到达。')
  if (!response.ok || !data || data.error) {
    const failure = data?.error
    throw Object.assign(new Error(failure?.message ?? failure ?? `ACP 请求失败（HTTP ${response.status}）。`), {
      code: failure?.code ?? `acp/http-${response.status}`,
    })
  }
  return data
}

/** 首帧及回退读取完整快照。增量与最近已应用版本不匹配时，让订阅从新快照恢复。 */
export function watchAcpSession(open, parameters, signal, receive, disconnected) {
  let snapshot
  const terminals = new Map()
  const query = new URLSearchParams({ ...parameters, delta: '1', anchors: '1' })
  watchSubscription(open, 'acp', query, signal, async (data, event, _id, active) => {
    if (event && !['message', 'snapshot', 'delta'].includes(event)) return
    let next = JSON.parse(data)
    let offset = 0
    if (event === 'delta') {
      const { baseRevision, from, removed = [], log, agyChanges, anchor, ...fields } = next
      if (!snapshot || snapshot.revision !== baseRevision || snapshot.log.length !== from) {
        throw new Error('ACP 历史版本已变化，正在重新读取。')
      }
      offset = from
      next = { ...snapshot, ...fields, log: snapshot.log.concat(log) }
      if (anchor) {
        const { index, requestId, before, nativeTurn } = anchor
        const input = snapshot.log[index]
        if (input?.kind !== 'prompt' || input.requestId !== requestId) throw new Error('Grok 回退位置已变化，正在重新读取。')
        next.log[index] = { ...input, before, nativeTurn }
      }
      if (agyChanges) {
        next.agyCalls = { ...snapshot.agyCalls }
        for (const [id, change] of Object.entries(agyChanges)) {
          const previous = next.agyCalls[id] ?? []
          if (change.from > previous.length) throw new Error('Antigravity 调用记录已变化，正在重新读取。')
          const calls = previous.slice(0, change.from).concat(change.rows)
          if (calls.length) next.agyCalls[id] = calls
          else delete next.agyCalls[id]
        }
      }
      for (const key of removed) delete next[key]
    }
    compactTerminalOutputs(next.log, terminals, offset, true)
    await receive(next, active, offset)
    snapshot = next
  }, error => {
    snapshot = undefined
    terminals.clear()
    disconnected?.(error)
  })
}
