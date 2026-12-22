import { once } from 'node:events'
import { isAbsolute } from 'node:path'
import { Worker, MessageChannel } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { codexSqliteHome, openCodexReader } from './app-server.mjs'
import { catalogSourceKinds, readThreads } from './catalog.mjs'
import { catalogCacheKey } from './catalog-cache.mjs'
import { historyIndexLocation } from './history-watch.mjs'
import { readInputTexts } from './user-input-search.mjs'
import { waitForRead } from '../shared/wait-for-read.js'

/** 仅传递目录中的身份字段。大条目解码、文件版本和只读 SQLite 查询都在 Worker 中完成。 */
export function projectionReader(directory, signal, replies = false) {
  const { database } = historyIndexLocation(undefined, directory)
  if (!database) return async () => []
  const worker = new Worker(new URL('./input-projection-worker.mjs', import.meta.url), {
    workerData: { directory, database, replies },
  })
  const stopped = new AbortController()
  worker.on('error', () => stopped.abort())
  worker.on('exit', () => stopped.abort())
  signal.addEventListener('abort', () => { stopped.abort(); worker.terminate() }, { once: true })
  return async (rows, read = false) => {
    if (stopped.signal.aborted || !rows.length) return []
    const threads = rows.map(({ id, path, source, historyMode, archived }) => ({ id, path, source, historyMode, archived }))
    const { port1, port2 } = new MessageChannel()
    try {
      worker.postMessage({ threads, read, port: port2 }, [port2])
      const [result] = await once(port1, 'message', { signal: stopped.signal })
      return result
    } catch { return [] }
    finally { port1.close() }
  }
}

// 索引跟随只读连接。连接中断或换账户后必须由新的原生清单重新确认成员。
async function connect(service, socket, owner) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const catalog = new Map()
  const complete = new Set()
  const instance = randomUUID()
  let serial = 0
  let index, refreshing
  const lists = new Map()
  const changed = new Set()
  const reader = await openCodexReader(socket, signal, ({ method, params, id }) => {
    if (id != null) return
    // App Server 初始化也会发布账户通知，此时尚没有可失效的目录。
    if (method === 'account/updated') {
      if (index) void checkAccount()
      return
    }
    const key = params?.threadId ?? params?.thread?.id
    if (!key || !index) return
    if (method === 'thread/deleted') {
      catalog.delete(key)
      changed.delete(key)
      void index.remove([key]).catch(() => {})
    } else if (['thread/started', 'thread/reverted', 'thread/archived', 'thread/unarchived',
      'thread/status/changed', 'turn/started', 'turn/completed'].includes(method)
      || (method === 'item/completed' && params.item?.type === 'userMessage')) {
      if (!catalog.has(key) && method !== 'thread/started') return
      changed.add(key)
      if (catalog.has(key)) catalog.get(key).dirty = true
      if (method === 'thread/archived' || method === 'thread/unarchived') {
        const thread = catalog.get(key)
        if (thread) thread.archived = method === 'thread/archived'
      }
      setImmediate(() => { if (!signal.aborted && changed.size) void refresh().catch(() => {}) })
    }
  })
  void reader.closed.then(() => lifetime.abort())
  async function identity() {
    const { account } = await reader.request('account/read', { refreshToken: false }).catch(() => ({}))
    return catalogCacheKey([account?.type, account?.email, account?.workspaceName])
  }
  const [config, account] = await Promise.all([
    reader.request('config/read', { includeLayers: false }).catch(() => null), identity(),
  ])
  let checking
  function checkAccount() {
    return checking ??= identity().then(next => {
      if (account !== next) lifetime.abort()
    }).finally(() => { checking = undefined })
  }
  signal.throwIfAborted()
  const home = reader.initialize.codexHome
  const directory = codexSqliteHome(config, home)
  const replies = service.replies === true
  const project = projectionReader(isAbsolute(home ?? '') ? directory : undefined, signal, replies)
  const source = catalogCacheKey([reader.request.socketPath, home, directory, account])

  async function read(rows) {
    const local = await project(rows.map(row => row.thread), true)
    return Promise.all(rows.map(async (row, i) => {
      try {
        const { thread } = row
        if (thread.dirty || catalog.get(row.id) !== thread) return
        if (local[i]?.texts && row.local === local[i].version && !row.active) return local[i].texts
        const texts = await readInputTexts(reader.request, thread, replies)
        if (thread.dirty || catalog.get(row.id) !== thread) return
        if (row.local && (await project([thread]))[0]?.version !== row.local) return
        return texts
      } catch { return undefined }
    }))
  }
  index = service.open('codex:1:' + source, signal, read, { batchSize: 4, replies })

  function accept(thread, archived) {
    if (!catalogSourceKinds.includes(thread.source) || thread.ephemeral) return
    const previous = catalog.get(thread.id)
    if (previous && !previous.dirty && previous.updatedAt === thread.updatedAt && previous.archived === archived
      && previous.path === thread.path && previous.source === thread.source && previous.historyMode === thread.historyMode
      && previous.status?.type === thread.status?.type) return
    catalog.set(thread.id, { id: thread.id, source: thread.source, status: thread.status, historyMode: thread.historyMode,
      path: thread.path, updatedAt: thread.updatedAt, archived, generation: ++serial })
  }

  async function update(threads, full = false) {
    const local = await project(threads)
    signal.throwIfAborted()
    const rows = []
    for (const [i, thread] of threads.entries()) {
      if (catalog.get(thread.id) !== thread || thread.dirty) continue
      const active = thread.status?.type === 'active'
      const version = local[i]?.version
      const durable = !active && !!version
      rows.push({ id: thread.id, thread, active, local: version, durable,
        version: durable ? version : JSON.stringify([instance, thread.generation, version]) })
    }
    // 先处理本地投影，旧会话的 RPC 分页不能挡在它们前面。
    rows.sort((a, b) => Number(a.thread.historyMode === 'legacy') - Number(b.thread.historyMode === 'legacy'))
    await index.sync(rows, full && rows.length === catalog.size)
  }

  async function replace(threads, archived) {
    const ids = new Set(threads.map(t => t.id))
    for (const [id, thread] of catalog) if (thread.archived === archived && !ids.has(id)) catalog.delete(id)
    for (const thread of threads) accept(thread, archived)
    complete.add(archived)
    await update([...catalog.values()], complete.size === 2)
  }

  // 只重读通知指向的会话。未进入来源清单的任意客户端 ID 不能触发按 ID 读取。
  function refresh() {
    return refreshing ??= readChanges().finally(() => { refreshing = undefined })
  }

  async function readChanges() {
    const updates = []
    for (const id of [...changed]) {
      changed.delete(id)
      const previous = catalog.get(id)
      try {
        const { thread } = await reader.request('thread/read', { threadId: id })
        if (catalog.get(id) === previous && !changed.has(id)) {
          accept(thread, thread.archived ?? previous?.archived ?? false)
          if (catalog.has(id)) updates.push(catalog.get(id))
        }
      } catch {
        if (previous?.dirty) changed.add(id)
      }
    }
    if (updates.length) await update(updates)
  }

  async function* search({ sessionIds, query, archived = false, archivedIds, includeExec }, cancelled, available) {
    if (checking) await checking
    signal.throwIfAborted()
    const scopes = new Map([[archived, sessionIds]])
    if (Array.isArray(archivedIds) && archivedIds.length) scopes.set(true, archivedIds)
    await Promise.all([...scopes.keys()].map(group => {
      if (complete.has(group)) return
      if (!lists.has(group)) {
        const pending = readThreads(reader.request, { archived: group, sourceKinds: catalogSourceKinds })
          .then(threads => { if (!complete.has(group)) return replace(threads, group) })
          .finally(() => lists.delete(group))
        lists.set(group, pending)
      }
      return waitForRead(lists.get(group), cancelled)
    }))
    await refresh()
    cancelled.throwIfAborted()
    const wanted = new Map()
    for (const [group, ids] of scopes) for (const id of ids) wanted.set(id, group)
    const allowed = id => {
      const thread = catalog.get(id)
      return thread && !thread.dirty && thread.archived === wanted.get(id) && (includeExec === true || thread.source !== 'exec')
    }
    const ids = [...wanted.keys()].filter(allowed)
    await update(ids.map(id => catalog.get(id)))
    cancelled.throwIfAborted()
    for await (const items of index.search(query, ids, cancelled)) {
      if (checking) await checking
      signal.throwIfAborted()
      if (available && !available()) return
      yield items.filter(item => allowed(item.sessionId))
    }
    if ([...wanted.keys()].some(id => catalog.get(id)?.dirty)) throw new Error('部分会话尚未核实。')
  }
  return { signal, replace, search,
    activity(ids) {
      return update(ids.map(id => catalog.get(id)).filter(Boolean))
    } }
}

/** 来源插件可独立安装。只有目录或搜索实际使用该来源时才连接共享 App Server。 */
export function installCodexInputs(ctx, socket, available) {
  let current
  ctx.inject(['searchEverywhereInputIndex'], scope => {
    const owner = new AbortController()
    let opening
    function get() {
      if (!opening) {
        const promise = connect(scope.searchEverywhereInputIndex, socket, owner.signal)
        opening = promise
        const clear = () => { if (opening === promise) opening = undefined }
        promise.then(state => {
          if (state.signal.aborted) clear()
          else state.signal.addEventListener('abort', clear, { once: true })
        }, clear)
      }
      return opening
    }
    current = {
      warm(threads, archived) {
        if (available()) void get().then(value => value.replace(threads, archived)).catch(() => {})
      },
      activity(ids) {
        if (available()) void opening?.then(value => value.activity(ids)).catch(() => {})
      },
      async *search(body, signal) {
        const value = await waitForRead(get(), signal)
        yield* value.search(body, signal, available)
      },
    }
    scope.effect(() => () => { current = undefined; owner.abort() })
  })
  return () => current
}
