import { watchSubscription } from '../web-subscriptions.js'

function acpUrl(path, parameters) {
  const url = new URL(`api/acp/${path}`, document.baseURI)
  url.search = new URLSearchParams(parameters)
  return url
}

/** 同一页面的目录和操作共享 DSH 的认证与文档根路径。 */
export async function acpRequest(path, parameters, signal, action) {
  const response = await fetch(acpUrl(path, parameters), {
    cache: 'no-store', signal,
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

// ACP 恢复后重新读取权威快照，操作由原调用方保存提交回执。
export function watchAcpSession(open, parameters, signal, receive, disconnected) {
  watchSubscription(open, 'acp', new URLSearchParams(parameters), signal, (data, event) => {
    if (event === undefined || event === 'message' || event === 'snapshot') return receive(JSON.parse(data), signal)
  }, disconnected)
}
