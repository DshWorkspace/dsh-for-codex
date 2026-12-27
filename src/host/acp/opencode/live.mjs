import { AcpHostError } from '../errors.mjs'
import { openCodeInfo, openCodeRow } from './sessions.mjs'
import { openCodeRequestId, readOpenCodeHistory } from './history.mjs'
import { createOpenCodeEvents } from './events.mjs'
import { openCodeQueue, sendOpenCodeInput } from './input.mjs'
import { openCodeChanges } from './tools.mjs'
import { openCodeOptions } from './options.mjs'
import { openCodeInteractions } from './interactions.mjs'

/** 订阅先于读取。按同一原生 ID 补齐快照期间的事件，活跃输出直接写入既有增量流。 */
export function attachOpenCode(record, client, parent) {
  const { sessionId: sessionID, cwd } = record.info
  const transport = record.transport
  const lifetime = new AbortController()
  const signal = AbortSignal.any([parent, lifetime.signal])
  const live = { cwd, signal, open, start, receive, send, cancel, configure, changeQueue, compact, status,
    close: () => lifetime.abort(), queue: [], interactions: [], tasks: [] }
  const requested = new Set()
  const info = () => openCodeInfo(client, record.info, signal)
  const inbox = () => client.session.inbox.list({ sessionID }, { signal })
  const interactions = () => openCodeInteractions(client, sessionID, signal, () => refresh('interactions'))
  let options, project, initial, refreshing
  let pending = []

  async function open() {
    const session = await info()
    const [log, active, items, requests, settings] = await Promise.all([
      readOpenCodeHistory(client, sessionID, signal, record.nativeInputs, log => {
        if (!signal.aborted) record.nativePreview(log)
      }),
      client.session.active({ signal }), inbox(), interactions(), openCodeOptions(client, session, signal),
    ])
    signal.throwIfAborted()
    initial = openCodeRow(session, active)
    live.forkedFromId = session.fork?.sessionID
    options = settings
    live.interactions = requests
    live.queue = openCodeQueue(items, record.nativeInputs)
    project = createOpenCodeEvents(record, log, items)
    return { live, log, configOptions: settings.configOptions, availableCommands: settings.availableCommands }
  }

  function start() {
    if (initial.running) record.update({ sessionUpdate: 'state_update', state: 'running' })
    record.updateInfo(initial)
    drain()
  }

  function drain() {
    const batch = pending
    pending = undefined
    for (const event of batch) receive(event, true)
  }

  // 同一批通知合并成一次读取。读取期间有新变更时再核对一次，旧响应不会越过较新的清单。
  function refresh(...parts) {
    for (const part of parts) requested.add(part)
    return refreshing ??= Promise.resolve().then(async () => {
      try {
        while (requested.size && !signal.aborted) {
          const work = new Set(requested)
          requested.clear()
          const history = work.has('history')
          if (history) pending = []
          const session = history || work.has('options') || work.has('info') ? await info() : undefined
          const [log, active, items, requests, settings] = await Promise.all([
            history && readOpenCodeHistory(client, sessionID, signal, record.nativeInputs),
            session && client.session.active({ signal }),
            (history || work.has('queue')) && inbox(),
            work.has('interactions') && interactions(),
            work.has('options') && openCodeOptions(client, session, signal),
          ])
          if (signal.aborted) return
          if (items) {
            live.queue = openCodeQueue(items, record.nativeInputs)
            if (live.pending && live.queue.some(item => item.requestId === live.pending.requestId)) live.pending = undefined
          }
          if (requests) live.interactions = requests
          if (settings) {
            options = settings
            record.applyOptions(transport, settings)
          }
          if (history) {
            project = createOpenCodeEvents(record, log, items)
            record.applyHistory(transport, log, openCodeRow(session, active))
            drain()
          } else if (session) record.updateInfo(openCodeRow(session, active))
          if (items || requests) record.nativeChanged()
        }
      } catch {
        if (!signal.aborted) record.disconnect(new AcpHostError('OpenCode 会话同步中断，正在重新连接。', 503))
      } finally {
        refreshing = undefined
      }
    })
  }

  function receive(event, buffered = false) {
    if (signal.aborted) return
    const { type, data } = event
    if (pending) {
      pending.push(event)
      return
    }
    if (type === 'session.deleted' || type === 'session.moved') {
      record.disconnect(new AcpHostError('OpenCode 会话已移除或移动，请刷新目录。', 404))
      return
    }
    if (type.startsWith('permission.') || type.startsWith('form.')) return void refresh('interactions')
    if (!type.startsWith('session.') || type === 'session.model.selected' || type === 'session.agent.selected') {
      return void refresh('options')
    }
    if (project(event, buffered)) void refresh('history')
    if (type.startsWith('session.inbox.')) {
      if (type === 'session.inbox.cancelled') record.nativeInputs.delete(openCodeRequestId(data.inboxID))
      if (data.inboxID === live.pending?.id && (type === 'session.inbox.delivered' || type === 'session.inbox.cancelled')) {
        live.pending = undefined
      }
      void refresh('queue')
    }
    if (type === 'session.message.content.updated') void refresh('history')
    if (type === 'session.revert.committed') void refresh('history', 'options')
    if (type === 'session.idle' || (type.startsWith('session.execution.') && type !== 'session.execution.started')) {
      void refresh('info', 'queue', 'interactions')
    }
  }

  async function send(entry, steer) {
    const session = await info()
    if (session.revert) throw new AcpHostError('请先在 OpenCode 中处理已暂存的回退。', 409)
    if (steer && !record.running) throw new AcpHostError('OpenCode 当前轮次已结束，插话未送达。', 409)
    const result = await sendOpenCodeInput(client, record, entry, steer, options, signal)
    // 交付事件可以早于 HTTP 回执。定时任务需要持续看到原消息，直到该条输入真正得到回复。
    if (result?.type === 'user' && !live.queue.some(row => row.itemId === result.id)
      && !record.snapshot.log.some(row => row.requestId === entry.requestId)) {
      live.pending = { id: result.id, requestId: entry.requestId }
    }
    void refresh('queue')
  }

  async function changeQueue(inboxID, action) {
    const current = live.queue.find(row => row.itemId === inboxID)
    if (!current) throw new AcpHostError('OpenCode 队列已变化，请重新核对。', 409)
    if (action?.kind === 'remove') await client.session.inbox.cancel({ sessionID, inboxID }, { signal })
    else if (action?.kind === 'steer') await client.session.inbox.update({ sessionID, inboxID, delivery: 'steer' }, { signal })
    else throw new AcpHostError('OpenCode 不支持此队列操作。', 409)
    await refresh('queue')
  }

  async function cancel() {
    if (!record.running) throw new AcpHostError('没有可停止的 OpenCode 轮次。', 409)
    const result = await client.session.interrupt({ sessionID, resume: false }, { signal })
    if (!result.interrupted) throw new AcpHostError('OpenCode 此轮已结束，请核对当前会话。', 409)
  }

  function configure(id, value) {
    return options.configure(id, value)
  }

  function compact() {
    return client.session.compact({ sessionID }, { signal })
  }

  async function status(stop) {
    // 变更属于原生整轮，不能当作某一次工具的结果。仅在用户查看状态时读取，不请求提示正文。
    const options = { signal: AbortSignal.any([signal, stop]) }
    const [usage, files] = await Promise.all([
      client.experimental.session.contextUsage({ sessionID, includeText: false }, options).catch(() => undefined),
      client.session.diff({ sessionID, context: 3 }, options).catch(() => undefined),
    ])
    options.signal.throwIfAborted()
    return { model: record.info.model,
      ...(usage?.window && { context: { used: usage.window.measured, total: usage.window.limit } }),
      ...(files?.length && { changes: openCodeChanges({}, { files }) }) }
  }
  return live
}
