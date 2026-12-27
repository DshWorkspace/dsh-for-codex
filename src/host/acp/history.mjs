import { AcpHostError } from './errors.mjs'
import { catalogInfo, listHistory, searchHistory, invalidateHistorySearch, inputRows, readIndexedInputs } from './history-catalog.mjs'
import { readGrokHistory, readTranscript, readHistoryOptions, replayEntry } from './history-read.mjs'
import { compactTerminalOutputs } from '../../shared/acp-history.js'
import { readAntigravityHistory, sessionSummary, terminalOwnsSession, watchAntigravity } from './antigravity-history.mjs'
import { antigravitySessions } from './antigravity-subagents.mjs'
import { mutateHistory } from './history-actions.mjs'
import { grokRequest } from './extensions.mjs'
import { waitForRead } from '../../shared/wait-for-read.js'

const actions = new Set(['search', 'hasPrompts', 'rename', 'archive', 'unarchive', 'delete', 'fork', 'rewind'])
const recentLimit = 16
const idleDelays = [5000, 10000, 20000, 40000]

/** 每个来源独立保管游标、目录及待提交的重放。只读查阅不启动会话写进程。 */
export function createAcpHistory({ records, discovered, session, connect, write, ownerSignal, hubs }) {
  const snapshots = new WeakMap()
  const pending = new Map()
  const writing = new Set()
  const subscriptions = new WeakMap()
  const listed = new WeakSet()
  const options = new WeakMap()
  const observers = new WeakMap()
  const users = new WeakMap()
  const releases = new WeakMap()
  const closing = new WeakMap()
  const recent = new Set()

  // 原生 ID 来自已发现的目录或本 Host 的新建回执。网页不能用未知 ID 探查本机文件。
  function localHistory(transport, record, capabilities) {
    const { sessionId, parentId } = record.info
    const home = capabilities.antigravity && transport.antigravityHome
    const known = discovered.get(sessionId)
    // 子会话从不通过 session/load 打开。目录撤销或切换来源后不能沿用旧地址读取。
    const verifyParent = parentId || (!known && !record.created)
    const nativeParent = home && verifyParent ? sessionSummary(home, sessionId)?.parent_conversation_id || undefined : undefined
    if (parentId !== known?.parentId || parentId !== nativeParent) {
      throw new AcpHostError('找不到此 Antigravity 子会话。', 404)
    }
    if (home && (record.created || known) && /^[\w-]+$/u.test(sessionId)) return home
  }

  async function checkWriter(transport, record) {
    if (record.info.parentId) throw new AcpHostError('子会话仅支持查看历史。', 409)
    if (!transport.antigravityHome) return
    const home = localHistory(transport, record, await transport.ready)
    if (hubs?.owns(transport.antigravityHome, record.info.sessionId)) {
      throw new AcpHostError('Antigravity Web UI 正在使用此会话，请在原页面操作。', 409)
    }
    if (home && await terminalOwnsSession(home, record.info.sessionId, record.transport === transport && record.busy)) {
      throw new AcpHostError('终端正在使用此 Antigravity 会话，或共享服务仍有未完成的任务。请在终端处理后退出该会话再继续。', 409)
    }
    // 只有取得写入权才需要启动远程 ACP。等待握手期间 users 或 writing 仍持有原会话。
    if (transport.activate) await transport.activate()
  }

  // 只回收能从原生来源重新读取的正文。读游标对应完整前缀，必须随日志一起淘汰。
  function keepRecent(record) {
    const { sessionId } = record.info
    if (record.transport || record.busy || observers.has(record) || users.has(record) || writing.has(record)
      || pending.has(sessionId) || closing.has(record) || records.get(sessionId) !== record) return
    const { sessionRead, grok, loadSession, v2 } = record.capabilities
    if (!sessionRead && !grok && !loadSession && !v2) return
    recent.delete(record)
    recent.add(record)
    while (recent.size > recentLimit) {
      const oldest = recent.values().next().value
      recent.delete(oldest)
      const id = oldest.info.sessionId
      if (observers.has(oldest) || users.has(oldest) || writing.has(oldest) || pending.has(id) || closing.has(oldest)
        || !oldest.releaseHistory()) continue
      snapshots.delete(oldest)
      options.delete(oldest)
      if (!oldest.created && !oldest.snapshot.acceptedRequestIds.length && discovered.has(id) && records.get(id) === oldest) {
        records.delete(id)
      }
    }
  }

  /** 新会话在首个有效轮次落盘前不能关闭。只凭 Host 收到 prompt 并不能证明已保存。 */
  async function stored(record, transport, log) {
    if (log.some(entry => entry.replay && !entry.update?.childSessionId
      && ['user_message', 'user_message_chunk'].includes(entry.update?.sessionUpdate))) return true
    if (!log.some(entry => entry.kind === 'prompt')) return
    const { sessionId, cwd } = record.info
    const { air, sessionCapabilities } = record.capabilities
    let rows
    if (air?.includes('sessionBatchGet')) {
      const page = await transport.agent.request('_session/batch_get', { sessionIds: [sessionId] })
      rows = page.sessions
    } else if (sessionCapabilities?.list) {
      rows = await listHistory(transport, cwd, transport.signal)
    }
    return rows?.some(row => row.sessionId === sessionId)
  }

  /** 最后一个视图离开后给重连留出窗口。等队列、交互与后台任务全都结束才释放写入者。 */
  function releaseWhenIdle(record) {
    const { transport, capabilities } = record
    if (!transport) return keepRecent(record)
    if (transport.signal.aborted || !(capabilities.sessionRead || capabilities.loadSession || capabilities.v2)
      || !capabilities.sessionCapabilities?.close
      || observers.get(record)?.writers || users.has(record) || writing.has(record) || releases.has(record)
      || closing.has(record) || records.get(record.info.sessionId) !== record) return

    let timer, checking = false
    const stop = record.subscribe(schedule)
    function cancel() {
      clearTimeout(timer)
      stop()
      releases.delete(record)
    }
    function schedule() {
      clearTimeout(timer)
      if (record.transport !== transport || transport.signal.aborted) {
        // 视图已经离开，连接在关闭前自行断开。撤销自己的订阅后再交回近期缓存。
        cancel()
        keepRecent(record)
        return
      }
      if (!record.busy && !checking) wait(0)
    }
    function wait(attempt) {
      timer = setTimeout(async () => {
        if (transport.signal.aborted || ownerSignal.aborted) return cancel()
        const revision = record.revision
        checking = true
        // 核对和关闭串行执行。临时失败或列表暂未更新时有限重试，每次重新确认写入者。
        const released = await closeIdle().catch(error => error?.status === 409 ? undefined : false)
        checking = false
        if (releases.get(record) !== cancel) return
        if (record.revision !== revision) schedule()
        else if (released === false && attempt + 1 < idleDelays.length) wait(attempt + 1)
      }, idleDelays[attempt])
      timer.unref()
    }
    async function closeIdle() {
      const { status, acpManagement, queue, log, revision } = record.snapshot
      if (record.busy || status !== 'idle' || queue.length || acpManagement.tasks.length) return
      // Agent Host 已为原生空草稿分配身份。首条待发项也可能已撤销，不能只看草稿标记。
      // 没有持久化输入时只撤掉明细流，保留 daemon 中的会话和权限。
      if (transport.attach && !log.some(entry => entry.kind === 'prompt')) {
        cancel()
        record.detach(transport)
        keepRecent(record)
        return
      }
      const persisted = await stored(record, transport, log)
      if (!persisted) return persisted
      if (!transport.attach) await checkWriter(transport, record)
      // 落盘核对期间重新进入的页面或写操作会撤销本次释放。已发出的 close 则必须等响应。
      if (releases.get(record) !== cancel || transport.signal.aborted || record.snapshot.revision !== revision) return
      const task = transport.agent.request('session/close', { sessionId: record.info.sessionId }).then(() => {
        if (transport.signal.aborted || record.transport !== transport) return
        snapshots.delete(record)
        options.delete(record)
        record.detach(transport)
      }).catch(() => {
        // 关闭被 Agent 拒绝时保留原绑定，不让后台回收失败连带拒绝新视图和输入。
        return false
      }).finally(() => {
        closing.delete(record)
        // 关闭中短暂复访又离开时，旧观察已取消，新观察的释放曾被 closing 阻止。
        if (!releases.has(record)) releaseWhenIdle(record)
      })
      closing.set(record, task)
      return task
    }
    releases.set(record, cancel)
    schedule()
  }

  function discard(sessionId, message) {
    const record = records.get(sessionId)
    if (!record) return
    recent.delete(record)
    observers.get(record)?.controller.abort()
    records.delete(sessionId)
    record.disconnect(new AcpHostError(message, 404))
  }

  function remember(info) {
    // 首次目录到达前可能已按裸 ID 请求过会话。绑定的父级改变时，旧快照不能转给新地址。
    const record = records.get(info.sessionId)
    if (record && (record.info.parentId !== info.parentId || (record.capabilities.opencode && record.info.cwd !== info.cwd))) {
      discard(info.sessionId, '会话归属或工作目录已变化。')
    }
    discovered.set(info.sessionId, info)
    records.get(info.sessionId)?.updateInfo(info)
  }

  async function list(transport, cwd, signal) {
    const before = new Map(discovered)
    const listedRows = await listHistory(transport, cwd, signal)
    const capabilities = await transport.ready
    const rows = capabilities.antigravity && transport.antigravityHome
      ? await antigravitySessions(transport.antigravityHome, listedRows, records, cwd, before) : listedRows
    signal.throwIfAborted()
    transport.signal.throwIfAborted()
    const ids = new Set(rows.map(row => row.sessionId))
    if (capabilities.sessionCapabilities?.list) {
      if (cwd === undefined) listed.add(transport)
      for (const [id, item] of before) {
        if ((cwd === undefined || item.cwd === cwd) && !ids.has(id) && discovered.get(id) === item) {
          invalidateHistorySearch(transport, id)
          discovered.delete(id)
          if (capabilities.opencode || item.parentId) discard(id, '此会话已不在原生目录中。')
        }
      }
    }
    const current = []
    for (const row of rows) {
      // 分页中收到的订阅变更和本机删除优先于较旧的清单。
      const previous = before.get(row.sessionId)
      const latest = discovered.get(row.sessionId)
      if (previous !== latest) {
        if (latest) current.push(latest)
      } else {
        if (!row.updatedAt || row.running) invalidateHistorySearch(transport, row.sessionId)
        remember(row)
        current.push(row)
      }
    }
    return current
  }

  function notify(transport, method, params) {
    if (method === '_session/list/changes') {
      const active = subscriptions.get(transport)
      if (!active || ![...active.values()].some(item => item.id === params.subscriptionId)) return true
      for (const row of params.sessions ?? []) {
        invalidateHistorySearch(transport, row.sessionId)
        remember(catalogInfo(row))
      }
      for (const id of params.removed ?? []) {
        invalidateHistorySearch(transport, id)
        discovered.delete(id)
      }
      return true
    }
    if (method !== 'session/update') return false
    const read = pending.get(params.sessionId)
    if (read?.transport !== transport || !read.stage) return false
    // 回放完成前也可能收到许多替换快照。暂存区独立回收，读取成功后再合并旧前缀。
    const { update } = params
    read.stage.push(replayEntry(update, update.timestamp ?? update._meta?.timestamp))
    compactTerminalOutputs(read.stage, read.terminals ??= new Map(), read.stage.length - 1)
    return true
  }

  function followDirectory(transport, cwd, signal) {
    // 同一目录的多个浏览器与会话共用原生订阅，最后一个观察者离开时释放。
    let active = subscriptions.get(transport)
    if (!active) subscriptions.set(transport, active = new Map())
    let item = active.get(cwd)
    if (!item) {
      item = { count: 0 }
      active.set(cwd, item)
      item.ready = transport.agent.request('_session/list/subscribe', { cwd })
        .then(({ subscriptionId }) => { item.id = subscriptionId })
        .catch(() => { active.delete(cwd) })
    }
    item.count++
    signal.addEventListener('abort', () => {
      if (--item.count) return
      if (active.get(cwd) === item) active.delete(cwd)
      void item.ready.then(() => {
        if (!item.id || transport.signal.aborted) return
        return transport.agent.request('_session/list/unsubscribe', { subscriptionId: item.id })
      }).catch(() => {})
    }, { once: true })
  }

  /** 计划恢复没有视图代为释放。引用读取失败或等待连接时取消，也要交回空闲历史。 */
  async function read(record, signal = ownerSignal, readOnly = false, transcriptChanged = true) {
    recent.delete(record)
    try {
      return await load(record, signal, readOnly, transcriptChanged)
    } finally {
      releaseWhenIdle(record)
    }
  }

  /** 引用和导出只能读取已有记录，不能因此启动写会话。 */
  async function load(record, signal, readOnly, transcriptChanged) {
    const transport = connect()
    const capabilities = await waitForRead(transport.ready, signal)
    if (closing.has(record)) await waitForRead(closing.get(record), signal)
    signal.throwIfAborted()
    transport.signal.throwIfAborted()
    record.capabilities = capabilities
    const home = transport.antigravityHome && localHistory(transport, record, capabilities)
    if (transport.catalog && !home) throw new AcpHostError('找不到此 Antigravity 会话。', 404)
    if (home && record.transport === transport && !readOnly) {
      const previous = snapshots.get(record)
      const next = await readAntigravityHistory(home, record.info.sessionId, previous, signal, transcriptChanged).catch(() => previous)
      signal.throwIfAborted()
      if (record.transport === transport && !transport.signal.aborted && snapshots.get(record) === previous) {
        snapshots.set(record, next)
        record.observeAntigravity(home, next)
      }
    }
    if (record.running || writing.has(record) || users.has(record)) return
    if (transport.read && readOnly && !record.transport) {
      const log = await transport.read(record.info, signal)
      if (!record.transport) record.applyHistory(transport, log)
      return
    }
    if (home && record.transport === transport && !record.busy) {
      // 终端可在网页保持打开时接手。旧进程的 close 可能把缓存的摘要写回，不能对它执行关闭。
      const { status, queue, acpManagement, revision } = record.snapshot
      if (status !== 'idle' || queue.length || acpManagement.tasks.length) return
      const held = await terminalOwnsSession(home, record.info.sessionId)
      signal.throwIfAborted()
      if (record.revision !== revision || users.has(record) || writing.has(record)) return
      if (held) record.detach(transport)
    }
    if (record.transport === transport || (!home && !capabilities.sessionRead && !capabilities.grok)) {
      if (!readOnly) return waitForRead(record.open(transport), signal)
      return
    }
    const { sessionId } = record.info
    const inProgress = pending.get(sessionId)
    if (inProgress?.transport === transport) return waitForRead(inProgress.promise, signal)
    const work = { transport, stage: capabilities.sessionRead ? [] : undefined }
    const previous = snapshots.get(record)
    const combined = AbortSignal.any([signal, transport.signal])
    pending.set(sessionId, work)
    work.promise = (async () => {
      try {
        let next
        if (home) {
          next = await readAntigravityHistory(home, sessionId, previous, combined, transcriptChanged, record.info.parentId)
          if (record.info.parentId && !next?.stepCount) throw new AcpHostError('此 Antigravity 子会话暂无可读取的历史。', 404)
          if (!next) {
            // 刚启动的终端可能还没有写出第一行。此时 load 会在另一个进程缓存空会话。
            if (transport.catalog || await terminalOwnsSession(home, sessionId)) next = { log: [] }
            else if (!readOnly) {
              combined.throwIfAborted()
              return waitForRead(record.open(transport), signal)
            } else return
          }
        } else {
          next = capabilities.sessionRead
            ? await readTranscript(transport, record, previous, work.stage, combined)
            : await readGrokHistory(transport, record, previous, combined)
        }
        combined.throwIfAborted()
        if (record.transport || record.running || records.get(sessionId) !== record) return
        if (next.log !== record.snapshot.log || record.snapshot.status !== (next.status ?? 'idle')
          || home && next !== previous) {
          record.applyHistory(transport, next.log, next.info, next.status, next.tasks, home ? next : undefined)
        } else if (next.info) record.updateInfo(next.info)
        snapshots.set(record, next)
      } catch (error) {
        if (readOnly) throw error
        if (combined.aborted) return
        // 标准 fork 可以直接打开新会话。只读请求不能在同一连接读已打开的会话。
        if ((capabilities.grok && error.code === -32601 && !previous)
          || (error.code === -32600 && error.data?.reason === 'session_already_open')) {
          pending.delete(sessionId)
          return waitForRead(record.open(transport), signal)
        }
        if (!previous) record.disconnect(error)
        throw error
      } finally {
        if (pending.get(sessionId) === work) pending.delete(sessionId)
      }
    })()
    return work.promise
  }

  /** 整个原生写操作共用一次占用。包括准备附件、保存投递身份和等待配置回执。 */
  function use(record, signal, operation) {
    return write(signal, async transport => {
      if (writing.has(record)) throw new AcpHostError('正在修改会话历史，请稍后重试。', 409)
      recent.delete(record)
      releases.get(record)?.()
      users.set(record, (users.get(record) ?? 0) + 1)
      let release
      try {
        if (closing.has(record)) await waitForRead(closing.get(record), signal)
        const read = pending.get(record.info.sessionId)
        if (read) await waitForRead(read.promise, signal)
        await checkWriter(transport, record)
        signal.throwIfAborted()
        transport.signal.throwIfAborted()
        if (!transport.antigravityHome) snapshots.delete(record)
        // 加载由同一会话的多个观察者共享。单次投递超时只能终止它自己的等待。
        await waitForRead(record.open(transport), signal)
        signal.throwIfAborted()
        const home = localHistory(transport, record, record.capabilities)
        if (home && !record.running) {
          release = await followAntigravityRun(record, transport)
          record.observeAntigravity(home, snapshots.get(record))
        }
        return await operation(transport)
      } finally {
        const count = users.get(record) - 1
        if (count) users.set(record, count)
        else users.delete(record)
        release?.()
        releaseWhenIdle(record)
      }
    })
  }

  // 服务和网页共享一次文件订阅。没有网页的计划任务，以及关页后的在途工作也需要结束信号。
  async function followAntigravityRun(record, transport) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, transport.signal, ownerSignal])
    try {
      await watch(record, signal)
      signal.throwIfAborted()
    } catch (error) {
      controller.abort()
      throw error
    }
    return () => {
      if (signal.aborted || !record.busy) return controller.abort()
      const stop = record.subscribe(() => {
        if (!record.busy) controller.abort()
      })
      signal.addEventListener('abort', stop, { once: true })
    }
  }

  async function watch(record, signal = ownerSignal, web = false) {
    signal.throwIfAborted()
    const transport = connect()
    // 在第一次等待前登记观察者及其退出处理，快速切走也能把旧正文交回近期缓存。
    recent.delete(record)
    if (!web) releases.get(record)?.()
    let observer = observers.get(record)
    if (!observer || observer.transport !== transport) {
      observer = { count: 0, writers: 0, controller: new AbortController(), transport }
      observers.set(record, observer)
    }
    observer.count++
    // Web UI 只订阅历史。它不能因为继续观察而使已经离开的远程 ACP 一直占有写入连接。
    if (!web) observer.writers++
    signal.addEventListener('abort', () => {
      if (!web) observer.writers--
      if (--observer.count) {
        if (!web && !observer.writers) releaseWhenIdle(record)
        return
      }
      observer.controller.abort()
      if (observers.get(record) === observer) {
        observers.delete(record)
        releaseWhenIdle(record)
      }
    }, { once: true })
    if (observer.count > 1) return observer.ready
    return observer.ready = observe(record, transport, observer.controller.signal)
  }

  async function observe(record, transport, signal) {
    const lifecycle = AbortSignal.any([signal, transport.signal, ownerSignal])
    const capabilities = await waitForRead(transport.ready, lifecycle)
    lifecycle.throwIfAborted()
    if (capabilities.air?.includes('sessionListSubscribe')) followDirectory(transport, record.info.cwd, lifecycle)
    const home = transport.antigravityHome && localHistory(transport, record, capabilities)
    // 外部会话只有在页面跟随时才需要静默提示。目录和其他会话的写入不能重置计时。
    let waiting
    let observed
    function trackExternalProgress() {
      const snapshot = snapshots.get(record)
      if (lifecycle.aborted || record.transport || !snapshot || observed === snapshot) return
      observed = snapshot
      clearTimeout(waiting)
      if (snapshot.status !== 'running' || snapshot.progress) return
      waiting = setTimeout(() => {
        if (record.transport || snapshots.get(record) !== snapshot) return
        record.applyHistory(transport, snapshot.log, snapshot.info, snapshot.status, snapshot.tasks,
          { ...snapshot, progress: { kind: 'waiting' } })
      }, 60_000)
      waiting.unref()
    }
    if (home) lifecycle.addEventListener('abort', () => clearTimeout(waiting), { once: true })
    if (home) watchAntigravity(home, record.info.sessionId, async (changed, database) => {
      const loading = pending.get(record.info.sessionId)
      if (loading) await loading.promise.catch(() => {})
      // 后台命令的退出步骤可能先于空闲摘要落盘，两者都到达后才撤下任务。
      const last = snapshots.get(record)
      if (!changed && !database && !last?.awaitingReply && last?.status !== 'running') return
      if (!lifecycle.aborted && records.get(record.info.sessionId) === record) {
        await read(record, lifecycle, false, changed)
        trackExternalProgress()
      }
    }, lifecycle)
    if (capabilities.sessionRead || capabilities.grok) {
      const refresh = setInterval(() => {
        if (!lifecycle.aborted && !record.transport && records.get(record.info.sessionId) === record) {
          void read(record, lifecycle).catch(() => {})
        }
      }, 4000)
      refresh.unref()
      lifecycle.addEventListener('abort', () => clearInterval(refresh), { once: true })
    }
    if (capabilities.sessionRead || capabilities.grok || home) {
      transport.signal.addEventListener('abort', () => {
        if (!signal.aborted && !record.transport && record.snapshot.status !== 'unavailable') record.disconnect(transport.signal.reason)
      }, { once: true, signal })
    }
    await read(record, lifecycle)
    if (home) trackExternalProgress()
    if (record.info.parentId || record.transport || record.info.running || lifecycle.aborted || users.has(record) || writing.has(record)
      || options.get(record) === transport) return
    options.set(record, transport)
    const response = await readHistoryOptions(transport, record, lifecycle).catch(() => undefined)
    if (lifecycle.aborted || !response) {
      if (options.get(record) === transport) options.delete(record)
      return
    }
    if (!record.transport && records.get(record.info.sessionId) === record) record.applyOptions(transport, response)
  }

  // 复用引用与导出的只读入口。只有 list/load 的来源不能为搜索启动写会话。
  function inputReader(caps, signal) {
    if (caps.sessionRead || caps.grok || caps.antigravity) return async info => {
      const record = session(info.sessionId, info.cwd)
      await read(record, signal, true)
      return record.snapshot.log
    }
  }

  async function inputs(transport, { rows, ids, catalog, replies }, signal) {
    const caps = await waitForRead(transport.ready, signal)
    const result = rows
      ? await readIndexedInputs(transport, caps, discovered, records, rows, signal, inputReader(caps, signal), replies)
      : inputRows(transport, caps, discovered, records, ids)
    transport.signal.throwIfAborted()
    return catalog ? { rows: result, complete: listed.has(transport) } : result
  }

  async function action(body, signal, prepare) {
    if (!actions.has(body.action)) throw new AcpHostError('未知的会话操作。', 400)
    if (body.action === 'search') {
      const transport = connect()
      const caps = await waitForRead(transport.ready, signal)
      const readLog = body.userInputs === true && inputReader(caps, signal)
      const result = await searchHistory(transport, discovered, records, body, signal, readLog)
      transport.signal.throwIfAborted()
      if (!body.userInputs) for (const { info } of result.items) discovered.set(info.sessionId, info)
      return result
    }
    const { sessionId, cwd } = body
    const known = records.get(sessionId)?.info ?? discovered.get(sessionId)
    if (!known) throw new AcpHostError('找不到此 Agent 的会话。', 404)
    if (body.action === 'hasPrompts') {
      // Grok 在零长度页也返回完整输入索引。无需打开会话或取回聊天正文。
      const page = await grokRequest(connect(), 'session/updates', { sessionId, cwd: known.cwd, offset: 0, limit: 0 }, signal)
      return Array.isArray(page?.promptStarts) ? { hasPrompts: page.promptStarts.length > 0 } : {}
    }
    const record = session(sessionId, cwd)
    return write(signal, async transport => {
      if (writing.has(record) || users.has(record)) throw new AcpHostError('正在修改会话，请稍后重试。', 409)
      releases.get(record)?.()
      writing.add(record)
      try {
        if (closing.has(record)) await closing.get(record)
        await pending.get(sessionId)?.promise
        await checkWriter(transport, record)
        const result = await mutateHistory(transport, record, body, signal, prepare)
        transport.signal.throwIfAborted()
        if (result.deleted || body.action === 'rewind') invalidateHistorySearch(transport, sessionId)
        if (result.deleted) {
          discovered.delete(sessionId)
          discard(sessionId, '会话已删除。')
        } else if (result.session) {
          if (!result.session.sessionId) throw new AcpHostError('Agent 没有返回会话 ID。')
          remember(result.session)
        }
        if (['rewind', 'archive', 'unarchive'].includes(body.action)) {
          snapshots.delete(record)
          options.delete(record)
        }
        return result
      } finally {
        writing.delete(record)
        releaseWhenIdle(record)
      }
    })
  }

  return { list, read, watch, notify, use, action, inputs, remember, releaseWhenIdle, handles: action => actions.has(action),
    // 写操作和 Hub 打开都先同步登记，再跨异步边界。只读观察者不占用写入权。
    writing: id => {
      const record = records.get(id)
      return Boolean(record && (writing.has(record) || users.has(record) || closing.has(record)
        || record.transport || record.busy || record.hasQueue))
    } }
}
