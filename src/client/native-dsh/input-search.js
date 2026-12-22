import { EventSourceParserStream } from 'eventsource-parser/stream'
import { readInputMatches } from '../api.js'
import { acpRequest } from '../native-acp/transport.js'
import { searchResultLimit } from '../thread-search.js'
import { iterateCodexPages } from '../../shared/pages.js'

/** 查询词和目录只放在请求体。旧 Host 仍返回单个 JSON 页，沿用原游标或分批方式。 */
async function* inputPages(route, body, signal, replies) {
  const response = await fetch(new URL('api/' + route, document.baseURI), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true, replies }), cache: 'no-store', signal,
  })
  if (!response.ok) throw new Error('无法搜索用户输入。')
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    const page = await response.json()
    yield page
    if (body.agentId) {
      // 旧 ACP 服务在找到第 21 条结果时停止，需要继续处理余下的范围。
      if (page.items.length > searchResultLimit) {
        const found = new Set(page.items.map(item => item.sessionId))
        const missing = body.sessionIds.filter(id => !found.has(id))
        for (let i = 0; i < missing.length; i += searchResultLimit) {
          signal.throwIfAborted()
          const sessionIds = missing.slice(i, i + searchResultLimit)
          yield await acpRequest('action', {}, signal, { ...body, sessionIds })
        }
      }
    } else {
      if (page.nextCursor) yield* iterateCodexPages(cursor => readInputMatches({ ...body, cursor }, signal), page.nextCursor)
      if (body.archivedIds?.length) {
        const { archivedIds, ...ordinary } = body
        yield* iterateCodexPages(cursor => readInputMatches({ ...ordinary, archived: true, sessionIds: archivedIds, cursor }, signal))
      }
    }
    return
  }
  const frames = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
  for await (const frame of frames) {
    signal.throwIfAborted()
    const page = JSON.parse(frame.data)
    if (page.failed) throw new Error('部分用户输入无法读取。')
    if (page.done) return
    yield page
  }
  throw new Error('用户输入查询中断。')
}

async function* codexPages(query, sessions, signal, includeExec, replies) {
  const scopes = Map.groupBy(sessions, row => Boolean(row.archived))
  const archived = !scopes.has(false)
  const sessionIds = scopes.get(archived).map(row => row.id)
  const archivedIds = archived ? undefined : scopes.get(true)?.map(row => row.id)
  yield* inputPages('codex/search-inputs', { query, sessionIds, archivedIds, archived, includeExec }, signal, replies)
}

/** 各来源独立注册，映射表只来自面板本次给出的目录。独立页和聚合页沿用控制器的身份规则。 */
export function installInputSearch(ctx, sourceId, identity, showExec) {
  ctx.inject(['searchEverywhere'], scope => scope.effect(() => scope.searchEverywhere.register({
    id: 'harness.inputs.' + sourceId,
    ownsSession: id => identity(id).sourceId === sourceId,
    async *userInputs({ query, sessions, signal, replies }) {
      const displayIds = new Map()
      const rows = sessions.map(({ id, archived }) => {
        const { nativeId } = identity(id)
        displayIds.set(nativeId, id)
        return { id: nativeId, archived }
      })
      const pages = sourceId === 'codex' ? codexPages(query, rows, signal, showExec.getSnapshot(), replies)
        : inputPages('acp/action', { agentId: sourceId, action: 'search', query, userInputs: true,
          sessionIds: rows.map(row => row.id), filter: 'show' }, signal, replies)
      let failed = false
      for await (const page of pages) {
        if (page.failed) failed = true
        yield page.items.map(({ sessionId, snippet, reply }) => ({
          sessionId: displayIds.get(sessionId), ...reply ? { reply } : { snippet },
        }))
      }
      if (failed) throw new Error('部分用户输入无法读取。')
    },
  })))
}
