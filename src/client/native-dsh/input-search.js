import { readInputMatches } from '../api.js'
import { acpRequest } from '../native-acp/transport.js'
import { searchResultLimit } from '../thread-search.js'
import { iterateCodexPages } from '../../shared/pages.js'

/** 与侧栏共用归档范围和 exec 开关。按原生游标续查，不能用本页核实后的条数判断是否结束。 */
async function* codexPages(query, sessions, signal, includeExec) {
  const scopes = Map.groupBy(sessions, row => Boolean(row.archived))
  for (const [archived, rows] of scopes) {
    const sessionIds = rows.map(row => row.id)
    yield* iterateCodexPages(cursor => {
      signal.throwIfAborted()
      return readInputMatches({ query, sessionIds, archived, includeExec, cursor }, signal)
    })
  }
}

async function* acpPages(agentId, query, sessions, signal) {
  for (let i = 0; i < sessions.length; i += searchResultLimit) {
    signal.throwIfAborted()
    const sessionIds = sessions.slice(i, i + searchResultLimit).map(row => row.id)
    yield await acpRequest('action', {}, signal, {
      agentId, action: 'search', query, userInputs: true, sessionIds, filter: 'show',
    })
  }
}

/** 各来源独立注册，映射表只来自面板本次给出的目录。独立页和聚合页沿用控制器的身份规则。 */
export function installInputSearch(ctx, sourceId, identity, showExec) {
  ctx.inject(['searchEverywhere'], scope => scope.effect(() => scope.searchEverywhere.register({
    id: 'harness.inputs.' + sourceId,
    ownsSession: id => identity(id).sourceId === sourceId,
    async *userInputs({ query, sessions, signal }) {
      const displayIds = new Map()
      const rows = sessions.map(({ id, archived }) => {
        const { nativeId } = identity(id)
        displayIds.set(nativeId, id)
        return { id: nativeId, archived }
      })
      const pages = sourceId === 'codex' ? codexPages(query, rows, signal, showExec.getSnapshot())
        : acpPages(sourceId, query, rows, signal)
      let failed = false
      for await (const page of pages) {
        if (page.failed) failed = true
        yield page.items.map(({ sessionId, snippet }) => ({ sessionId: displayIds.get(sessionId), snippet }))
      }
      if (failed) throw new Error('部分用户输入无法读取。')
    },
  })))
}
