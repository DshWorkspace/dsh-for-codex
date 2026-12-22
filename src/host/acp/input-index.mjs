import { createHash } from 'node:crypto'
import { serviceCall } from './service-launch.mjs'
import { inputResponse } from '../input-stream.mjs'

/** 一个连接只使用所属 Profile 的本机 IPC。浏览器只能提交查询和缩小范围的 ID。 */
export function installAcpInputs(ctx, settings, available) {
  let current
  ctx.inject(['searchEverywhereInputIndex'], scope => {
    const agents = new Map()
    function clear() {
      for (const { owner } of agents.values()) owner.abort()
      agents.clear()
    }
    const unsubscribe = settings.subscribe(clear)
    current = (session, agentId) => {
      if (!session.inputIndex || !available()) return
      const config = settings.agents.find(agent => agent.id === agentId && agent.enabled !== false)
      if (!config) return
      const existing = agents.get(agentId)
      if (existing?.session === session) return existing
      existing?.owner.abort()
      const owner = new AbortController()
      const { signal } = owner
      const release = () => owner.abort()
      session.once('close', release)
      signal.addEventListener('abort', () => session.off('close', release), { once: true })
      const key = createHash('sha256').update(JSON.stringify(config)).digest('hex')
      const call = (params, lifetime) => serviceCall(session, '/input-index', { agentId, ...params }, lifetime)
      const service = scope.searchEverywhereInputIndex
      const replies = service.replies === true && session.indexedReplies
      const index = service.open('acp:1:' + key, signal, rows => call({ rows, replies }, signal), { batchSize: 6, replies })
      let pending
      function sync() {
        return pending ??= call({ catalog: true }, signal).then(async ({ rows, complete }) => {
          await index.sync(rows, complete)
          return new Map(rows.map(row => [row.id, row.version]))
        }).finally(() => { pending = undefined })
      }
      async function* search({ query, sessionIds }, cancelled) {
        const versions = await sync()
        const ids = sessionIds.filter(id => versions.has(id))
        for await (const items of index.search(query, ids, cancelled)) {
          const rows = await call({ ids: items.map(item => item.sessionId) }, cancelled)
          const allowed = new Set(rows.filter(row => row.version === versions.get(row.id)).map(row => row.id))
          if (!available() || signal.aborted) return
          yield items.filter(item => allowed.has(item.sessionId))
        }
      }
      const state = { session, owner, warm: () => void sync().catch(() => {}),
        response: (body, cancelled) => inputResponse(search(body, cancelled), cancelled, body.replies) }
      agents.set(agentId, state)
      return state
    }
    scope.effect(() => () => { current = undefined; unsubscribe(); clear() })
  })
  return (session, id) => current?.(session, id)
}
