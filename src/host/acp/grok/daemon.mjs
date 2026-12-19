import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { acpAgentPresets } from '../../../shared/acp-presets.js'
import { cancelledInteraction } from '../interactions.mjs'
import { AcpHostError } from '../errors.mjs'
import { openAcpTransport } from '../transport.mjs'
import { openDaemon } from './rpc.mjs'
import { grokHome } from './acp-timing.mjs'

const all = { allWorkspaces: true, includeArchived: true, local: {} }

function summary(row) {
  const [cwd, ...additionalDirectories] = row.workspace?.workspacePaths ?? []
  if (!row.sessionId || !cwd || !isAbsolute(cwd) || row.cloud || row.parent || row.sideChat) return
  return { sessionId: row.sessionId, cwd, title: row.title, updatedAt: row.updatedAt, model: row.modelId,
    archived: Boolean(row.marks?.isArchived), pinned: Boolean(row.marks?.pinnedAtMs), unread: Boolean(row.marks?.isUnread),
    running: Boolean(row.runningTurnId || row.status?.endsWith('_RUNNING') || row.status?.endsWith('_AWAITING_INPUT')),
    ...(additionalDirectories.length && { additionalDirectories }) }
}

// ListSessions 也列出从未发送的会话。分支可能没有最近轮次的结果，只核对快照中的轮次引用，不取正文。
async function isDraft(peer, row, running, signal) {
  const { sessionId, updatedAt, lastEventId, queueRevision } = row
  if (running || row.lastTurnOutcome) {
    peer.drafts.delete(sessionId)
    return false
  }
  if (row.status !== 'AGENT_HOST_SESSION_STATUS_IDLE') return
  const previous = peer.drafts.get(sessionId)
  if (updatedAt && previous?.updatedAt === updatedAt && previous.lastEventId === lastEventId
    && previous.queueRevision === queueRevision) return previous.blank
  try {
    const { checkpoint } = await peer.call('ReadSession', { sessionId }, signal)
    const state = checkpoint?.conversationState
    if (!state) return
    let blank = !state.turns?.length && !state.lastRun
    if (blank && queueRevision) {
      const queue = await peer.call('ListQueuedTurns', { sessionId }, signal)
      blank = !queue.turns?.length
    }
    if (updatedAt) peer.drafts.set(sessionId, { updatedAt, lastEventId, queueRevision, blank })
    return blank
  } catch {
    // 单条快照不可用时仍展示该行，不能将未核实的历史用作新会话。
    signal.throwIfAborted()
  }
}

async function endpointFile(path) {
  const file = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!file) return
  if (process.platform === 'win32' && file.isFile()) {
    const pipe = (await readFile(path, 'utf8')).trim()
    if (pipe.startsWith('\\\\.\\pipe\\')) return pipe
  }
  if (file.isSocket() && file.uid === process.getuid()) return path
  throw new AcpHostError('无法确认 Grok 本机端点归属。', 403)
}

// 同一存储可以被多个 daemon 列出。Linux 上空闲 TUI 仍持有 Grok 的会话写锁。
// 只查锁的持有者，绝不获取、释放或替换 Grok 的锁。
async function writer(directory, id) {
  if (process.platform !== 'linux' || !/^[\w-]+$/u.test(id)) return
  const lock = await stat(join(directory, 'session-writers', id + '.lock')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!lock) return
  const major = (lock.dev >> 8) & 0xfff
  const minor = (lock.dev & 0xff) | ((lock.dev >> 12) & 0xfff00)
  for (const row of (await readFile('/proc/locks', 'utf8')).split('\n')) {
    const match = /FLOCK\s+ADVISORY\s+WRITE\s+(\d+) ([\da-f]+):([\da-f]+):(\d+)/iu.exec(row)
    if (match && Number(match[4]) === lock.ino && parseInt(match[2], 16) === major && parseInt(match[3], 16) === minor) {
      return Number(match[1])
    }
  }
}

/** 来源独占自己的 CLI 进程。终端和外部常驻 daemon 只借用连接，绝不向其发送 ShutdownDaemon。 */
export async function grokDaemons(subprocess, { command, env, profileId, sourceId }, signal, changed) {
  const home = grokHome(env)
  const directory = join(home, 'agent-host')
  const configured = env.GROK_AGENT_HOST_SOCKET
  const primary = configured || join(directory, 'daemon.sock')
  // 同一来源复用锁文件与 Grok 自身的日志轮换，避免每次打开 Web 都创建新的运行目录。
  const key = createHash('sha256').update(JSON.stringify([profileId, sourceId])).digest('hex').slice(0, 14)
  const managedSocket = join(home, 'dsh-' + key + '.sock.daemon')
  const peers = new Map()
  const opening = new Map()
  let main
  let timer
  function remove(peer) {
    if (peers.get(peer.path) === peer) {
      peers.delete(peer.path)
      peer.close()
      if (!signal.aborted) changed()
    }
  }
  async function subscribe(peer) {
    for await (const event of peer.watch('WatchSessions', all, signal)) {
      const row = event.added?.session ?? event.updated?.session
      if (event.snapshot) {
        peer.rows.clear()
        for (const row of event.snapshot.sessions ?? []) peer.rows.set(row.sessionId, row)
      } else if (row) peer.rows.set(row.sessionId, row)
      else if (event.deleted) {
        peer.rows.delete(event.deleted.sessionId)
        peer.drafts.delete(event.deleted.sessionId)
      } else continue
      changed(peer, row)
    }
    throw new Error('WatchSessions ended')
  }
  async function open(path) {
    const socket = await endpointFile(path)
    if (!socket) return
    signal.throwIfAborted()
    const rpc = openDaemon(socket, signal)
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)])
      // 执行模式由 Grok 决定。握手仅核对模式，不通过切换参数改变正在运行的服务。
      const probe = desiredLocalLoopEnabled => rpc.call('GetDaemonInfo',
        { expectedApiSchemaRevision: '1', desiredLocalLoopEnabled }, timeout)
      const info = await probe(true).catch(error => {
        if (!error.message.includes('local_loop_enabled mismatch')) throw error
        return probe(false)
      })
      if (info.apiSchemaRevision !== '1' || !info.processPid || !info.capabilities?.includes('agent_host_read_session.v1')) {
        throw new AcpHostError('Grok Agent Host 协议不兼容，请检查 Grok Build 版本。', 409)
      }
      const peer = { ...rpc, path, pid: info.processPid, localLoop: info.localLoopEnabled,
        caps: info.capabilities, rows: new Map(), drafts: new Map(), get closed() { return rpc.closed } }
      peers.set(path, peer)
      void subscribe(peer).catch(() => remove(peer))
      return peer
    } catch (error) {
      rpc.close()
      throw error
    }
  }
  function dial(path) {
    if (peers.has(path)) return peers.get(path)
    if (!opening.has(path)) opening.set(path, open(path).finally(() => opening.delete(path)))
    return opening.get(path)
  }
  async function discover() {
    if (configured) return
    const paths = (await readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })).filter(name => /^daemon-\d+\.sock$/u.test(name)).map(name => join(directory, name))
    paths.push(join(home, 'leader.sock.daemon'))
    await Promise.allSettled(paths.map(dial))
  }
  async function launch() {
    // 独立 leader 能握手却没有订阅登录。由 Grok CLI 持有专属 daemon 并维护登录，
    // 带 cwd 的只读请求会等待它启动并交付凭据。会话读写始终通过原生端点。
    const { args } = acpAgentPresets.find(preset => preset.id === 'grok')
    const cli = openAcpTransport(subprocess, { command, args, env: { ...env, GROK_AGENT_HOST_SOCKET: managedSocket } },
      signal, () => {}, cancelledInteraction)
    const ready = AbortSignal.any([signal, cli.signal, AbortSignal.timeout(60000)])
    await cli.ready
    await cli.agent.request('session/list', { cwd: process.cwd() }, { cancellationSignal: ready })
    return dial(managedSocket)
  }
  main = await dial(primary)
  if (!main && !configured) main = await dial(join(home, 'leader.sock.daemon')) ?? await launch()
  if (!main) throw new AcpHostError('未找到指定的 Grok Agent Host。', 503)
  await discover()
  if (!configured) {
    for (const folder of [home, directory]) {
      try {
        watch(folder, { signal, persistent: false }, (_, name) => {
          if (!name?.endsWith('.sock') && !name?.endsWith('.daemon')) return
          clearTimeout(timer)
          timer = setTimeout(() => discover().catch(() => {}), 120)
        }).on('error', () => {})
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  }

  async function list(cwd, stop) {
    await discover()
    if (!peers.has(main.path)) throw new AcpHostError('Grok 主服务已断开。', 503)
    const result = new Map()
    await Promise.all([...peers.values()].map(async peer => {
      let cursor
      do {
        const { sessions = [] } = await peer.call('ListSessions', { ...all, ...cursor, limit: 200 }, stop)
        for (const row of sessions) {
          const info = summary(row)
          if (!info || (cwd !== undefined && info.cwd !== cwd)) continue
          info.blank = await isDraft(peer, row, info.running, stop)
          const before = result.get(info.sessionId)
          if (!before || info.running || (!before.running && before.updatedAt < info.updatedAt)) result.set(info.sessionId, info)
        }
        if (sessions.length < 200 || !peer.caps.includes('agent_host_list_paging.v1')) break
        const last = sessions.at(-1)
        if (cursor?.updatedBeforeSessionId === last.sessionId) throw new AcpHostError('Grok 目录分页游标未前进。')
        cursor = { updatedBeforeMs: String(Date.parse(last.updatedAt)), updatedBeforeSessionId: last.sessionId }
      } while (true)
    }))
    return [...result.values()]
  }
  async function locate(id, cwd) {
    await discover()
    const pid = await writer(directory, id)
    const active = [...peers.values()].filter(peer => peer.rows.get(id)?.runningTurnId)
    const peer = pid ? [...peers.values()].find(peer => peer.pid === pid)
      : active.length > 1 ? undefined : active[0] ?? main
    if (!peer) throw new AcpHostError('另一 Grok 进程持有此会话，无法确认连接目标。', 409)
    const { sessions = [] } = await peer.call('ListSessions', { ...all, sessionId: id })
    const row = sessions.find(item => item.sessionId === id)
    if (!row || !summary(row)) throw new AcpHostError('Grok 原生目录中没有该会话，旧版会话可切回 ACP 查看。', 404)
    if (cwd && summary(row).cwd !== cwd) throw new AcpHostError('Grok 工作目录已经变更，请刷新。', 409)
    return { peer, row }
  }
  return { main, list, locate, managed: main.path === managedSocket }
}

/** 仅向订阅者报告目录失效。多个 daemon 的同批变化共享一次有权限校验的清单读取。 */
export function watchGrokDirectory(changes, signal) {
  let dispose
  return new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      let timer
      const send = () => {
        timer = undefined
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode('data: {}\n\n'))
      }
      const notify = () => { timer ??= setTimeout(send, 150) }
      const heartbeat = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode(': heartbeat\n\n'))
      }, 20000)
      heartbeat.unref()
      const close = () => { dispose(); controller.close() }
      dispose = () => {
        clearTimeout(timer)
        clearInterval(heartbeat)
        changes.removeEventListener('directory', notify)
        signal.removeEventListener('abort', close)
      }
      changes.addEventListener('directory', notify)
      signal.addEventListener('abort', close, { once: true })
      send()
    },
    cancel() { dispose?.() },
  }), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
}
