import { isWorkspaceDirectory } from './workspace-paths.mjs'

/** 仅处理已接收首条消息或用户刚打开的单条 DSH 会话。目录由原生会话头决定。 */
export function createWorkspaceMembershipRoute(ctx) {
  const { workspaceRegistry, sessions, sessionPersistence } = ctx
  const pending = new Map()

  async function attach(sessionId) {
    const header = sessions.get(sessionId)?.header ?? (await sessionPersistence.stat(sessionId))?.header
    if (!header?.cwd || header.origin === 'subagent' || header.origin === 'side' || !await isWorkspaceDirectory(header.cwd)) return false
    if (workspaceRegistry.list().some(row => row.sessionIds.includes(sessionId))) return true
    // 原生注册表按真实目录串行创建或复用，挂接时还会校验会话头，保留已有顺序。
    const workspace = await workspaceRegistry.create(header.cwd)
    await workspace.attachSession(sessionId)
    return true
  }

  return {
    path: '/api/aggregate/workspace-membership', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') return Response.json({ error: '只接受 JSON 请求。' }, { status: 415 })
      const { sessionId } = await request.json().catch(() => null) ?? {}
      if (!sessionId || typeof sessionId !== 'string') return Response.json({ error: '缺少会话 ID。' }, { status: 400 })
      if (!pending.has(sessionId)) pending.set(sessionId, attach(sessionId).finally(() => pending.delete(sessionId)))
      try {
        return Response.json({ attached: await pending.get(sessionId) })
      } catch (error) {
        return Response.json({ error: error.message || '工作区登记失败。' }, { status: 409 })
      }
    },
  }
}
