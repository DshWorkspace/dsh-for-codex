import { isJsonRequest, json, readJsonBody } from './json-route.mjs'
import { isWorkspaceDirectory } from './workspace-paths.mjs'

/** 仅处理已接收首条消息或用户刚打开的单条 DSH 会话。目录由原生会话头决定。 */
export function createWorkspaceMembershipRoute(ctx) {
  const { workspaceRegistry, sessions, sessionPersistence } = ctx
  const pending = new Map()

  async function attach(sessionId) {
    const header = sessions.get(sessionId)?.header ?? (await sessionPersistence.stat(sessionId))?.header
    if (!header?.cwd || header.origin === 'subagent' || header.origin === 'side' || !await isWorkspaceDirectory(header.cwd)) return false
    if (workspaceRegistry.list().some(row => row.sessionIds.includes(sessionId))) return true
    // 允许多个项目共享主目录的宿主上，不能按注册顺序替用户决定归属。
    if ((await workspaceRegistry.findByMainDirectory?.(header.cwd))?.length > 1) return false
    const workspace = await workspaceRegistry.create(header.cwd)
    await workspace.attachSession(sessionId)
    return true
  }

  return {
    path: '/api/aggregate/workspace-membership', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (!isJsonRequest(request)) return json({ error: '只接受 JSON 请求。' }, 415)
      const { sessionId } = await readJsonBody(request) ?? {}
      if (!sessionId || typeof sessionId !== 'string') return json({ error: '缺少会话 ID。' }, 400)
      if (!pending.has(sessionId)) pending.set(sessionId, attach(sessionId).finally(() => pending.delete(sessionId)))
      try {
        return json({ attached: await pending.get(sessionId) })
      } catch (error) {
        return json({ error: error.message || '工作区登记失败。' }, 409)
      }
    },
  }
}
