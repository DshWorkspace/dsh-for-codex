import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isLocalSessionId } from '../../shared/local-session.js'
import { waitForRead } from '../../shared/wait-for-read.js'
import { isWorkspaceDirectory } from '../workspace-paths.mjs'
import { antigravityPaths, readAntigravityHistory, sessionSummary, terminalOwnsSession, watchAntigravity } from './antigravity-history.mjs'
import { antigravityPendingStep } from './antigravity-outcome.mjs'
import { runningSummary } from './antigravity-subagents.mjs'
import { webConversation } from './antigravity-web.mjs'
import { serveAntigravityExtension } from './antigravity-extension/proxy.mjs'
import { AcpHostError } from './errors.mjs'

const unavailable = () => new AcpHostError('Antigravity Web UI 启动失败，请检查 agy 是否支持 --hub 及本机登录。', 503)
const occupied = () => new AcpHostError('此会话正由其他入口使用。请在原入口处理，结束后再打开。', 409, 'antigravity/occupied')
const encoder = new TextEncoder()

// --hub-port=0 在 agy 中表示固定的 4400，不能用来隔离同时打开的会话。
async function localPort() {
  await using server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

/** 只接受本次子进程给出的回环入口。stdout 含有网页启动凭据，不能将原行或解析错误写入日志。 */
async function launch(subprocess, config, paths, cwd, lifetime) {
  const port = await localPort()
  lifetime.signal.throwIfAborted()
  const child = subprocess.spawn({
    argv: [config.command, '--hub', '--hub-port=' + port, '--gemini_dir=' + paths.gemini, '--app_data_dir=' + paths.app],
    cwd, env: config.env, signal: lifetime.signal, graceMs: 1500,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 4096 } },
  })
  const exit = () => lifetime.abort(unavailable())
  void child.done.then(exit, exit)
  const ready = Promise.withResolvers()
  const lines = createInterface({ input: child.stdout })
  const fail = () => ready.reject(unavailable())
  lines.on('error', fail)
  lines.once('close', fail)
  lines.on('line', line => {
    const match = /http:\/\/(?:localhost|127\.0\.0\.1):\d+\/[^\s\x1b]+/.exec(line)
    if (!match || !URL.canParse(match[0])) return
    const url = new URL(match[0])
    if (url.port === String(port) && url.hash) ready.resolve(url.href)
  })
  try {
    return await waitForRead(ready.promise, AbortSignal.any([lifetime.signal, AbortSignal.timeout(60000)]))
  } finally {
    lines.close()
    child.stdout.resume()
  }
}

// 不在普通目录、查询字符串或 WebSocket 重放缓存中传递启动地址。断开只释放这一份视图。
function streamHub(hub, view, url, signal, release) {
  let dispose
  const end = AbortSignal.any([signal, hub.lifetime.signal])
  return new Response(new ReadableStream({
    start(controller) {
      const close = () => { dispose(); controller.close() }
      const heartbeat = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode('\n'))
      }, 20000)
      heartbeat.unref()
      dispose = () => {
        end.removeEventListener('abort', close)
        clearInterval(heartbeat)
        release()
      }
      if (end.aborted) return close()
      end.addEventListener('abort', close, { once: true })
      controller.enqueue(encoder.encode(JSON.stringify({ url, view: view.id, workspaceUri: pathToFileURL(view.session.cwd).href }) + '\n'))
    },
    cancel() { dispose() },
  }), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } })
}

// agy 会缓存已加载的历史。交还写入权时只记住进度，不保留正文、订阅或会话占用。
function progress(row) {
  return row && [row.step_count, row.last_modified_time]
}

/** 每个来源按需保留一个可接收新会话的进程。写入权仍由整个 Profile 按数据目录和会话仲裁。
 * 配置或缓存失效时，原进程只保留尚未释放的会话，不能中断另一页的工作。 */
export function createAntigravityHubs(subprocess, owner, acpBusy, changed) {
  const configurations = new Map()
  const current = new Map()
  const views = new Map()
  const sessions = new Map()
  const key = (home, id) => home + '\0' + id

  function stale(hub, id) {
    return hub.released.has(id) && !isDeepStrictEqual(hub.released.get(id), progress(sessionSummary(hub.home, id)))
  }

  function retire(hub) {
    current.delete(hub.source)
    if (!hub.sessions.size) hub.lifetime.abort()
  }

  function configure(source, startup) {
    const config = startup?.connection === 'web-ui' ? startup : undefined
    if (isDeepStrictEqual(configurations.get(source), config)) return
    if (config) configurations.set(source, config)
    else configurations.delete(source)
    const hub = current.get(source)
    if (hub) retire(hub)
  }

  function create(source, config, paths, cwd) {
    const lifetime = new AbortController()
    const hub = { lifetime, home: paths.home, source, config, sessions: new Set(), released: new Map() }
    current.set(source, hub)
    const close = () => lifetime.abort()
    owner.addEventListener('abort', close, { once: true })
    lifetime.signal.addEventListener('abort', () => {
      owner.removeEventListener('abort', close)
      if (current.get(source) === hub) current.delete(source)
      for (const session of hub.sessions) {
        session.idle?.abort()
        sessions.delete(key(hub.home, session.id))
      }
      changed(hub)
    }, { once: true })
    hub.ready = launch(subprocess, config, paths, cwd, lifetime)
      .then(url => serveAntigravityExtension(url, lifetime.signal)).catch(() => {
        lifetime.abort()
        throw unavailable()
      })
    return hub
  }

  function claim(hub, id, cwd) {
    const address = key(hub.home, id)
    let session = sessions.get(address)
    if (!session) {
      session = { id, hub, cwd, refs: 0 }
      sessions.set(address, session)
      hub.sessions.add(session)
      hub.released.delete(id)
      if (!isLocalSessionId(id)) {
        // 页面切走后不再有 iframe 通知。按 Hub 持有的会话订阅一次，和空闲交接共用监听。
        session.watcher = new AbortController()
        const signal = AbortSignal.any([session.watcher.signal, hub.lifetime.signal])
        watchAntigravity(hub.home, id, (_, database) => {
          if (database) {
            const waiting = interaction(hub.home, id)
            if (waiting !== session.waiting) {
              session.waiting = waiting
              changed(hub)
            }
          }
          session.wake?.()
        }, signal)
        session.waiting = interaction(hub.home, id)
      }
      changed(hub)
    } else if (session.hub !== hub || session.cwd !== cwd) throw occupied()
    session.idle?.abort()
    session.idle = undefined
    session.refs++
    return session
  }

  function interaction(home, id) {
    const pending = antigravityPendingStep(home, id)
    if (pending === 'approval' || pending === 'question') return pending
  }

  // 目录也可能被已加载的只读历史覆盖。只在确认归属后合入当前交互，不传递操作句柄。
  function catalogInfo(home, info, source) {
    const session = sessions.get(key(home, info.sessionId))
    if (!session) return info
    const waiting = session.hub.source === source && session.waiting
    return { ...info, hubActive: true, ...(waiting && { running: true, webWaiting: waiting }) }
  }

  // 切换页内路由后 presence 可能延迟数十秒释放。文件锁释放没有内容变更通知，
  // 必须再核对；正在执行或等待审批的会话则由原生文件变化唤醒。
  function release(session) {
    if (--session.refs || session.hub.lifetime.signal.aborted) return
    const { hub, id } = session
    const idle = session.idle = new AbortController()
    let timer
    function schedule() {
      if (timer || idle.signal.aborted) return
      timer = setTimeout(check, 5000)
      timer.unref()
    }
    async function check() {
      timer = undefined
      if (!isLocalSessionId(id)) {
        const row = sessionSummary(hub.home, id)
        if (runningSummary(row) || antigravityPendingStep(hub.home, id)) return
        try {
          if (await terminalOwnsSession(hub.home, id)) return schedule()
          const history = await readAntigravityHistory(hub.home, id, undefined, idle.signal)
          if (idle.signal.aborted) return
          if (history?.status === 'running') return
        } catch {
          // 暂时无法核对锁或历史时不能把写入权交给 ACP。
          return schedule()
        }
        const latest = sessionSummary(hub.home, id)
        if (runningSummary(latest) || !isDeepStrictEqual(progress(row), progress(latest))) return schedule()
        if (current.get(hub.source) === hub) hub.released.set(id, progress(row))
      }
      idle.abort()
      session.watcher?.abort()
      sessions.delete(key(hub.home, id))
      hub.sessions.delete(session)
      if (!hub.sessions.size && current.get(hub.source) !== hub) hub.lifetime.abort()
      else changed(hub)
    }
    session.wake = schedule
    idle.signal.addEventListener('abort', () => {
      clearTimeout(timer)
      session.wake = undefined
    }, { once: true })
    schedule()
  }

  async function attach(hub, id, cwd, signal) {
    const view = { id: randomUUID(), session: claim(hub, id, cwd) }
    views.set(view.id, view)
    const close = () => {
      if (views.delete(view.id)) release(view.session)
    }
    try {
      const url = await waitForRead(hub.ready, signal)
      return streamHub(hub, view, url, signal, close)
    } catch (error) {
      close()
      throw error
    }
  }

  async function open(source, id, cwd, signal) {
    const config = configurations.get(source)
    const paths = config && antigravityPaths(config)
    if (!paths) throw new AcpHostError('此来源尚未启用 Web UI。', 409)
    const address = key(paths.home, id)
    if (!sessions.has(address)) {
      if (!isLocalSessionId(id)) {
        if (webConversation(sessionSummary(paths.home, id))?.cwd !== cwd) {
          throw new AcpHostError('找不到该工作区中的 Antigravity 主会话。', 404)
        }
        if (await terminalOwnsSession(paths.home, id) && !sessions.has(address)) throw occupied()
      }
      if (!await isWorkspaceDirectory(cwd)) throw new AcpHostError('Antigravity 工作目录不可用。', 400)
    }
    signal.throwIfAborted()
    if (configurations.get(source) !== config) throw new AcpHostError('Antigravity 来源配置已更新，请重新连接。', 409)
    const existing = sessions.get(address)
    if (existing) {
      if (existing.hub.source !== source || !isDeepStrictEqual(existing.hub.config, config)) throw occupied()
      return attach(existing.hub, id, cwd, signal)
    }
    let hub = current.get(source)
    if (acpBusy(paths.home, id)) throw occupied()
    if (hub && stale(hub, id)) {
      retire(hub)
      hub = undefined
    }
    return attach(hub ?? create(source, config, paths, cwd), id, cwd, signal)
  }

  // 停用或删除配置后只允许找回原服务中的已有会话。不能用旧参数启动新的进程。
  function draining(source) {
    const rows = []
    for (const { hub, id } of sessions.values()) {
      if (hub.source !== source || isLocalSessionId(id)) continue
      const info = webConversation(sessionSummary(hub.home, id))
      if (info) rows.push(catalogInfo(hub.home, info, source))
    }
    return rows
  }

  function resume(source, id, cwd, signal) {
    for (const session of sessions.values()) {
      if (source === session.hub.source && session.id === id && !isLocalSessionId(id)) {
        return attach(session.hub, id, cwd, signal)
      }
    }
    throw new AcpHostError('原 Antigravity 会话已释放。', 404)
  }

  async function track(source, token, id) {
    const view = views.get(token)
    const hub = view?.session.hub
    if (!hub || hub.source !== source || !/^[\w-]+$/.test(id) || isLocalSessionId(id)) {
      throw new AcpHostError('Antigravity 页面已失效。', 409)
    }
    // 首发 URL 通知可能比摘要提交早。先订阅再读取，同一个请求只等本次 ID 的落盘。
    const ready = Promise.withResolvers()
    const waiter = new AbortController()
    const lifetime = AbortSignal.any([hub.lifetime.signal, waiter.signal, AbortSignal.timeout(15000)])
    function inspect() {
      const row = sessionSummary(hub.home, id)
      if (!row) return
      const session = webConversation(row)
      if (session) ready.resolve(session)
      else ready.reject(new AcpHostError('无法核对 Antigravity 主会话的工作区。', 409))
    }
    // 已提交的首发即使关页也必须核对。多个通知交错时，只有最新导航接替该视图的引用。
    const previous = view.session
    previous.refs++
    view.pending = waiter
    try {
      watchAntigravity(hub.home, id, inspect, lifetime)
      inspect()
      const info = await waitForRead(ready.promise, lifetime)
      lifetime.throwIfAborted()
      if (info.cwd !== previous.cwd) throw new AcpHostError('Antigravity 已切换工作区，请从侧栏重新打开。', 409)
      if (stale(hub, id)) {
        throw new AcpHostError('Antigravity 历史已更新，请从侧栏重新打开。', 409)
      }
      if (!sessions.has(key(hub.home, id)) && acpBusy(hub.home, id)) throw occupied()
      const next = claim(hub, id, info.cwd)
      if (views.has(token) && view.pending === waiter) {
        release(view.session)
        view.session = next
      } else release(next)
      return info
    } finally {
      waiter.abort()
      release(previous)
    }
  }

  return { configure, open, track, draining, resume, catalogInfo,
    owns: (home, id) => sessions.has(key(home, id)),
    active: source => Array.from(sessions.values()).some(session => session.hub.source === source),
  }
}
