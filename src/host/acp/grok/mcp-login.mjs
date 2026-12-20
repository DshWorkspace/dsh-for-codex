import { randomUUID } from 'node:crypto'
import { externalWebUrl } from '../../../shared/external-url.js'
import { AcpHostError } from '../errors.mjs'

const unconfirmed = () => new AcpHostError('Grok 未确认此 MCP 服务的授权，请核对后重试。', 409)

// 审批按原生标识选取服务，登录 RPC 只接受名称。二者必须指向同一条会话记录。
async function serverFor(live, target, signal) {
  const { servers = [] } = await live.peer.call('Grok.ListMcpServers', { sessionId: live.sessionId, refresh: true }, signal)
  const matches = servers.filter(row => target.serverIdentifier
    ? row.serverIdentifier === target.serverIdentifier : row.name === target.name)
  const [row] = matches
  if (matches.length !== 1 || !row.name || !row.serverIdentifier || (target.name && row.name !== target.name)
    || servers.some(other => other !== row && other.name === row.name)) throw unconfirmed()
  return row
}

/** 登录流可能先发授权 URL，也可能直接结束。首个事件供发起端展示，只有 signedIn 和同一服务的
 * ready 都到达才算成功。关闭会话或撤回交互只取消本次监听，不影响 Grok 的其他登录者。 */
export function startMcpLogin(live, target) {
  const owner = new AbortController()
  const signal = AbortSignal.any([live.signal, owner.signal])
  const first = Promise.withResolvers()
  const attemptId = randomUUID()
  const attempt = { attemptId, state: 'pending', first: first.promise, close: () => owner.abort() }

  async function run() {
    const row = await serverFor(live, target, signal)
    if (row.ready) return row
    if (!row.needsSignIn) throw unconfirmed()
    const params = { sessionId: live.sessionId, serverName: row.name }
    for await (const event of live.peer.watch('Grok.SignInMcpServer', params, signal)) {
      if (event.failed) throw unconfirmed()
      if (event.openUrl) {
        const authorizationUrl = externalWebUrl(event.openUrl.url)
        if (!authorizationUrl?.startsWith('https:')) throw unconfirmed()
        first.resolve({ state: 'pending', authorizationUrl, attemptId })
      }
      if (event.signedIn) {
        const updated = await serverFor(live, row, signal)
        if (updated.ready) {
          attempt.signedIn = true
          return updated
        }
        throw unconfirmed()
      }
    }
    throw unconfirmed()
  }
  void run().then(row => {
    attempt.server = { name: row.name, serverIdentifier: row.serverIdentifier }
    attempt.state = 'success'
    first.resolve({ state: 'success' })
  }, () => {
    attempt.state = 'failed'
    first.reject(unconfirmed())
  }).finally(() => {
    // 已结束的尝试只留结果供设置页核对，不再保留含一次性链接的 Promise。
    attempt.first = undefined
  })
  return attempt
}

/** 登录请求只允许原发起端从操作回执取得链接，不写入会话快照。继续时再次核对登录归属。 */
export function mcpAuth(live, serverIdentifier) {
  let attempt
  const form = { mode: 'login', serverName: 'Grok', message: '登录并授权 MCP 服务 ' + serverIdentifier }
  return { view: { form }, close: () => attempt?.close(), async answer(_, submitted) {
    const action = submitted?.action
    if (action === 'cancel' || action === 'decline') return { mcpAuthRequestResponse: { rejected: {} } }
    if (action === 'login') {
      if (!attempt || attempt.state === 'failed') attempt = startMcpLogin(live, { serverIdentifier })
      if (attempt.state === 'pending') {
        const result = await attempt.first
        if (result.authorizationUrl) return result
      }
    } else if (action !== 'accept') throw unconfirmed()
    if (attempt?.state !== 'success') throw unconfirmed()
    const server = await serverFor(live, attempt.server, live.signal)
    if (!server.ready) throw unconfirmed()
    return { mcpAuthRequestResponse: { approved: {} } }
  } }
}
