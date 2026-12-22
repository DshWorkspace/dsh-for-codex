import { isDeepStrictEqual } from 'node:util'
import { acpHistoryTurns } from '../../shared/acp-history.js'
import { acpContentParts, acpMessageText, acpStandaloneItem, acpSubagentId, collectAcpSteers,
  mergeAcpMessage, mergeAcpTool } from '../../shared/acp-messages.js'
import { AcpHostError } from './errors.mjs'
import { grokRequest } from './extensions.mjs'

export function replayEntry(update, timestamp) {
  const time = typeof timestamp === 'number' ? timestamp < 1e11 ? timestamp * 1000 : timestamp : Date.parse(timestamp)
  return { kind: 'update', update, time: Number.isFinite(time) ? time : Date.now(), replay: true }
}

/**
 * 搜索和 agy 调用关联只取根轮次正文。沿用聊天的分片归并，不解码附件或构造工具卡片。
 * 全文检索跨轮记住后台调用、插话和子会话。agy 已确定单轮范围时只读该段，不重扫历史。
 */
export function* turnMessages(log, from, end = log.length) {
  const turns = from === undefined ? acpHistoryTurns(log) : []
  const sent = new Set()
  collectAcpSteers(sent, log, from ?? 0, end)
  const children = new Set()
  const backgroundTools = new Map()
  // 旧记录可能从助手消息开始。保留这段前缀，每遇到根输入就重置本轮消息和调用身份。
  let start = from ?? 0
  for (let index = 0; index <= turns.length; index++) {
    const limit = turns[index]?.start ?? end
    if (start === limit) continue
    const messages = new Map()
    const tools = new Map()
    const items = []
    const promptSent = log[start].kind === 'prompt' && log[start].requestId !== undefined
    for (let position = start; position < limit; position++) {
      const entry = log[position]
      const { update } = entry
      if (update?.childSessionId) continue
      const kind = update?.sessionUpdate
      if (entry.kind === 'prompt' || entry.kind === 'steer') {
        items.push({ kind: 'user', blocks: [{ type: 'text', text: acpMessageText(entry.content ?? []) }] })
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        mergeAcpTool(items, tools, entry, backgroundTools)
      } else if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
        // 独立推理占用消息位置，推理内容不进入检索。
        mergeAcpMessage(items, messages, entry, position, [])
      } else if (kind === 'agent_message_chunk' || kind === 'agent_message'
        || (kind === 'user_message_chunk' || kind === 'user_message') && (entry.replay || !promptSent)) {
        mergeAcpMessage(items, messages, entry, position, acpContentParts(entry))
      } else {
        const standalone = acpStandaloneItem(entry, position, sent)
        if (standalone) items.push(standalone)
        const id = acpSubagentId(update)
        if (id && !children.has(id)) {
          children.add(id)
          items.push({ kind: 'subagent' })
        }
      }
    }
    // ACP 没有统一的 phase。按根轮次的实际消息顺序判断，工具前的答复属于过程。
    const last = items.findLast(item => item.kind === 'tool' || item.answerPosition != null)
    for (const item of items) {
      if (item.answerPosition != null) item.reply = item === last ? 'final' : 'commentary'
      if (item.kind === 'user' || item.kind === 'tool' || item.answerPosition != null) yield item
    }
    start = limit
  }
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
    for (const entry of stage) {
      const { update } = entry
      if (!update.childSessionId && update.sessionUpdate === 'session_info_update') {
        if (Object.hasOwn(update, 'title')) info.title = update.title
        if (update.updatedAt) info.updatedAt = update.updatedAt
        if (!update._meta) continue
      }
      if (update.sessionUpdate === 'replay_complete' || update.capabilities?.read) continue
      entries.push(entry)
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
