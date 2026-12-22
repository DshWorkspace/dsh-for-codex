import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isLocalSessionId } from '../../shared/local-session.js'
import { waitForRead } from '../../shared/wait-for-read.js'
import { isWorkspaceDirectory } from '../workspace-paths.mjs'
import { antigravityPaths, readAntigravityHistory, sessionSummary, terminalOwnsSession, watchAntigravity } from './antigravity-history.mjs'
import { antigravityPendingStep } from './antigravity-outcome.mjs'
import { runningSummary } from './antigravity-subagents.mjs'
import { webConversation } from './antigravity-web.mjs'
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
function streamHub(hub, url, signal, release) {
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
      controller.enqueue(encoder.encode(JSON.stringify({ url, view: hub.view, workspaceUri: pathToFileURL(hub.cwd).href }) + '\n'))
    },
    cancel() { dispose() },
  }), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } })
}

/** 一个 Profile 共用占用表。同一数据目录即使配了两个来源也不能有两个 DSH 写入者。
 * 目录和活动步骤由 agy 写入。关闭最后一页会释放 presence，不能据此结束进程。 */
export function createAntigravityHubs(subprocess, owner, acpBusy, changed) {
  const views = new Map()
  const sessions = new Map()
  const key = (home, id) => home + '\0' + id

  function claim(hub, id) {
    if (hub.ids.has(id)) return
    const address = key(hub.home, id)
    if (sessions.has(address) || acpBusy(hub.home, id)) throw occupied()
    sessions.set(address, hub)
    hub.ids.add(id)
    changed(hub)
  }

  // 同一页面内导航后，先前的任务可能仍在后台。等待所有关联会话都明确结束。
  function releaseIdle(hub) {
    if (hub.refs || hub.timer || hub.lifetime.signal.aborted) return
    hub.timer = setTimeout(async () => {
      hub.timer = undefined
      if (hub.refs || hub.lifetime.signal.aborted) return
      for (const id of hub.ids) {
        if (isLocalSessionId(id)) continue
        if (!hub.watching.has(id)) {
          hub.watching.add(id)
          watchAntigravity(hub.home, id, () => releaseIdle(hub), hub.lifetime.signal)
        }
        if (runningSummary(sessionSummary(hub.home, id)) || antigravityPendingStep(hub.home, id)) return
        // 摘要可能在等待后台工具时暂时变为空闲。与只读会话共用同一套轮次判定。
        const history = await readAntigravityHistory(hub.home, id, undefined, hub.lifetime.signal).catch(() => undefined)
        if (history?.status === 'running' || hub.refs || hub.lifetime.signal.aborted) return
      }
      hub.lifetime.abort()
    }, 5000)
    hub.timer.unref()
  }

  function create(config, paths, cwd, id) {
    const lifetime = new AbortController()
    const hub = { lifetime, home: paths.home, source: config.id, cwd, ids: new Set(), watching: new Set(),
      refs: 0, view: randomUUID() }
    claim(hub, id)
    views.set(hub.view, hub)
    const close = () => lifetime.abort()
    owner.addEventListener('abort', close, { once: true })
    lifetime.signal.addEventListener('abort', () => {
      owner.removeEventListener('abort', close)
      clearTimeout(hub.timer)
      views.delete(hub.view)
      for (const id of hub.ids) sessions.delete(key(hub.home, id))
      changed(hub)
    }, { once: true })
    hub.ready = launch(subprocess, config, paths, cwd, lifetime).catch(() => {
      lifetime.abort()
      throw unavailable()
    })
    return hub
  }

  async function attach(hub, source, cwd, signal) {
    if (hub.source !== source || hub.cwd !== cwd) throw occupied()
    clearTimeout(hub.timer)
    hub.timer = undefined
    hub.refs++
    const release = () => { hub.refs--; releaseIdle(hub) }
    try {
      const url = await waitForRead(hub.ready, signal)
      return streamHub(hub, url, signal, release)
    } catch (error) {
      release()
      throw error
    }
  }

  async function open(config, id, cwd, signal) {
    const paths = antigravityPaths(config)
    if (!paths || config.connection !== 'web-ui') throw new AcpHostError('此来源尚未启用 Web UI。', 409)
    const address = key(paths.home, id)
    const existing = sessions.get(address)
    if (existing) return attach(existing, config.id, cwd, signal)
    if (!isLocalSessionId(id)) {
      const info = webConversation(sessionSummary(paths.home, id))
      if (!info || info.cwd !== cwd) throw new AcpHostError('找不到该工作区中的 Antigravity 主会话。', 404)
      if (await terminalOwnsSession(paths.home, id) && !sessions.has(address)) throw occupied()
    }
    if (!await isWorkspaceDirectory(cwd)) throw new AcpHostError('Antigravity 工作目录不可用。', 400)
    signal.throwIfAborted()
    const hub = sessions.get(address) ?? create(config, paths, cwd, id)
    return attach(hub, config.id, cwd, signal)
  }

  // 停用或删除配置后只允许找回原服务中的已有会话。不能用旧参数启动新的进程。
  function draining(source) {
    const rows = []
    for (const hub of views.values()) {
      if (hub.source !== source) continue
      for (const id of hub.ids) {
        if (isLocalSessionId(id)) continue
        const info = webConversation(sessionSummary(hub.home, id))
        if (info) rows.push({ ...info, hubActive: true })
      }
    }
    return rows
  }

  function resume(source, id, cwd, signal) {
    for (const hub of views.values()) {
      if (source === hub.source && hub.ids.has(id) && !isLocalSessionId(id)) return attach(hub, source, cwd, signal)
    }
    throw new AcpHostError('原 Antigravity 会话已释放。', 404)
  }

  async function track(source, view, id) {
    const hub = views.get(view)
    if (!hub || hub.source !== source || !/^[\w-]+$/.test(id) || isLocalSessionId(id)) {
      throw new AcpHostError('Antigravity 页面已失效。', 409)
    }
    // 首发 URL 通知可能比摘要提交早。先订阅再读取，同一个请求只等本次 ID 的落盘。
    const ready = Promise.withResolvers()
    const waiter = new AbortController()
    // 一旦收到身份，关页不能撤销服务端的归属核对。否则可能在首次落盘前回收运行中的 Hub。
    const lifetime = AbortSignal.any([hub.lifetime.signal, waiter.signal, AbortSignal.timeout(15000)])
    function inspect() {
      const row = sessionSummary(hub.home, id)
      if (!row) return
      const session = webConversation(row)
      if (session) ready.resolve(session)
      else ready.reject(new AcpHostError('无法核对 Antigravity 主会话的工作区。', 409))
    }
    hub.refs++
    try {
      watchAntigravity(hub.home, id, inspect, lifetime)
      inspect()
      const info = await waitForRead(ready.promise, lifetime)
      lifetime.throwIfAborted()
      if (info.cwd !== hub.cwd) throw new AcpHostError('Antigravity 已切换工作区，请从侧栏重新打开。', 409)
      claim(hub, id)
      return info
    } finally {
      waiter.abort()
      hub.refs--
      releaseIdle(hub)
    }
  }

  return { open, track, draining, resume,
    owns: (home, id) => sessions.has(key(home, id)),
    active: source => Array.from(views.values()).some(view => view.source === source),
  }
}
