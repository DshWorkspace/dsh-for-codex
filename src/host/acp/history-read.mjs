import { isDeepStrictEqual } from 'node:util'
import { AcpHostError } from './transport.mjs'
import { grokRequest } from './extensions.mjs'

export function replayEntry(update, timestamp) {
  const time = typeof timestamp === 'number' ? timestamp < 1e11 ? timestamp * 1000 : timestamp : Date.parse(timestamp)
  return { kind: 'update', update, time: Number.isFinite(time) ? time : Date.now(), replay: true }
}

/** 通知先入暂存区。取消、失败以及无效游标恢复都不能污染上一份成功的历史。 */
export async function readTranscript(transport, record, previous, stage, signal) {
  const { sessionId, cwd } = record.info
  let cursorId = previous?.cursorId
  for (;;) {
    stage.length = 0
    const replayFrom = cursorId ? { type: 'cursor', cursorId } : { type: 'start' }
    let result
    try {
      result = await transport.agent.request('_session/read', { sessionId, cwd, replayFrom }, { cancellationSignal: signal })
    } catch (error) {
      signal.throwIfAborted()
      if (cursorId && error.code === -32602 && error.data?.reason === 'invalid_cursor') {
        cursorId = undefined
        continue
      }
      throw error
    }
    signal.throwIfAborted()
    const append = Boolean(cursorId && result.cursorId)
    const entries = []
    const info = {}
    for (const update of stage) {
      if (!update.childSessionId && update.sessionUpdate === 'session_info_update') {
        if (Object.hasOwn(update, 'title')) info.title = update.title
        if (update.updatedAt) info.updatedAt = update.updatedAt
        if (!update._meta) continue
      }
      if (update.sessionUpdate === 'replay_complete' || update.capabilities?.read) continue
      entries.push(replayEntry(update, update.timestamp ?? update._meta?.timestamp))
    }
    const log = append ? entries.length ? previous.log.concat(entries) : previous.log : entries
    return { cursorId: result.cursorId, log, info }
  }
}

function grokEntries(rows) {
  const entries = []
  for (const { method, params, timestamp } of rows) {
    const update = params?.update
    if (!update) continue
    if (method === 'session/update') entries.push(replayEntry(update, timestamp))
    if (method === '_x.ai/session/update') entries.push(replayEntry({ sessionUpdate: 'grok', ...update }, timestamp))
  }
  return entries
}

/** Grok 的 turnIndex 取尾部整轮，promptStarts 则是全量偏移，可直接分页补齐前缀。 */
async function readGrokPages(transport, input, previous, signal) {
  const request = params => grokRequest(transport, 'session/updates', { ...input, ...params }, signal)
  const size = 32
  if (previous?.count) {
    // 重叠检查一条记录，历史被回退或重写时不能把新分支混入旧分支。
    const delta = await request({ offset: previous.count - 1 })
    signal.throwIfAborted()
    if (isDeepStrictEqual(previous.tail, delta.updates?.[0]) && !delta.hasMore
      && previous.count - 1 + delta.updates.length === delta.totalCount) {
      const extra = grokEntries(delta.updates.slice(1))
      return { count: delta.totalCount, tail: delta.updates.at(-1), log: extra.length ? previous.log.concat(extra) : previous.log }
    }
  }
  const page = await request({ turnIndex: size })
  const { totalCount, promptStarts, updates } = page
  if (!Array.isArray(updates)) throw new AcpHostError('Agent 没有返回历史记录。')
  const prefix = []
  let end = totalCount - updates.length
  while (end > 0) {
    signal.throwIfAborted()
    const last = promptStarts?.indexOf(end) ?? -1
    const offset = last > size ? promptStarts[last - size] : last < 0 ? Math.max(0, end - 512) : 0
    if (offset >= end) throw new AcpHostError('Agent 返回了重复的历史分页。')
    const part = await request({ offset, limit: end - offset })
    if (part.updates.length !== end - offset || part.totalCount !== totalCount) {
      throw new AcpHostError('历史在加载时发生变化，请重新打开会话。', 409)
    }
    prefix.push(grokEntries(part.updates))
    end = offset
  }
  return { count: totalCount, tail: updates.at(-1), log: prefix.reverse().flat().concat(grokEntries(updates)) }
}

/** 元数据只取会话列表能展示的字段，不能透传 Agent 保存的完整状态列。 */
export async function readGrokHistory(transport, record, previous, signal) {
  const { sessionId, cwd } = record.info
  const input = { sessionId, cwd }
  const page = await readGrokPages(transport, input, previous, signal)
  if (page.log === previous?.log) return page
  const state = await grokRequest(transport, 'session/state', input, signal).catch(() => undefined)
  signal.throwIfAborted()
  const summary = state?.summary
  const info = {}
  if (summary?.generated_title || summary?.session_summary) info.title = summary.generated_title || summary.session_summary
  if (summary?.updated_at) info.updatedAt = summary.updated_at
  if (summary?.current_model_id) info.model = summary.current_model_id
  return { ...page, info }
}

/** 仅由页面首次观察时读取。导出和搜索不调用可能运行 SessionStart 钩子的 options 查询。 */
export async function readHistoryOptions(transport, record, signal) {
  const { sessionId, cwd, additionalDirectories, model } = record.info
  if (record.capabilities.sessionCapabilities?.options) {
    return transport.agent.request('session/options', {
      sessionId, cwd, ...(additionalDirectories && { additionalDirectories }),
    }, { cancellationSignal: signal })
  }
  if (record.capabilities.grok) {
    const [info, models, catalog] = await Promise.all([
      grokRequest(transport, 'session/info', { sessionId }, signal).catch(() => undefined),
      grokRequest(transport, 'models/list', {}, signal).catch(() => undefined),
      grokRequest(transport, 'commands/list', { cwd }, signal).catch(() => undefined),
    ])
    if (models?.availableModels || catalog?.commands) return {
      ...(models?.availableModels && { models: { ...models, currentModelId: info?.model ?? info?.currentModelId ?? model ?? models.currentModelId } }),
      availableCommands: catalog?.commands,
    }
  }
}
