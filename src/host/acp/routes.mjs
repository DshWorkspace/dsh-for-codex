import { once, setMaxListeners } from 'node:events'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { methods } from '@agentclientprotocol/sdk'
import { acpAgentMetadata, acpAgentSource } from '../acp-configuration.mjs'
import { createSubscriptionQuota } from '../subscription-quota.mjs'
import { AcpSession, acpSessionInfo } from './session.mjs'
import { AcpHostError, openAcpTransport, publicAcpError } from './transport.mjs'

const prefix = '/api/acp/'
const encoder = new TextEncoder()

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function required(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new AcpHostError(message, 400)
  return value
}

function directory(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new AcpHostError('请选择绝对路径的工作目录。', 400)
  return value
}

function sessionStream(session, signal) {
  let dispose
  let flush
  return new Response(new ReadableStream({
    start(controller) {
      if (signal.aborted) {
        controller.close()
        return
      }
      let sentRevision = -1
      const generation = session.recoveryGeneration
      flush = () => {
        const reconnect = generation !== session.recoveryGeneration
        if (!reconnect && controller.desiredSize <= 0) return
        const snapshot = session.snapshot
        if (sentRevision === snapshot.revision) return
        sentRevision = snapshot.revision
        // 掉线帧须送达并结束当前流，即使读端尚未取完上个快照。
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`))
        if (reconnect) close()
      }
      const close = () => { dispose(); controller.close() }
      const unsubscribe = session.subscribe(flush)
      const heartbeat = setInterval(() => {
        if (controller.desiredSize > 0) controller.enqueue(encoder.encode(': heartbeat\n\n'))
      }, 20_000)
      heartbeat.unref()
      dispose = () => {
        unsubscribe()
        clearInterval(heartbeat)
        signal.removeEventListener('abort', close)
      }
      signal.addEventListener('abort', close, { once: true })
      flush()
    },
    pull() { flush?.() },
    cancel() { dispose?.() },
  }), { headers: {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
  } })
}

function createAgent(ownerSignal, subprocess, remove) {
  const records = new Map()
  const discovered = new Map()
  const changes = new EventTarget()
  setMaxListeners(0, changes)
  let configuration
  let source
  let startup
  let current
  let pendingWrites = 0
  const quota = createSubscriptionQuota(subprocess, ownerSignal, async signal => {
    // 旧轮次可以留在旧进程完成，但其账户数据不能交给新配置。
    if (outdated()) throw new AcpHostError('Agent 启动配置正在切换。', 503)
    const transport = connect()
    await transport.ready
    signal.throwIfAborted()
    return transport.agent.request('_x.ai/billing', {}, { cancellationSignal: signal })
  })

  function assertEnabled() {
    if (!startup) throw new AcpHostError('未找到此 ACP Agent。', 404)
  }

  function outdated() {
    return current && !isDeepStrictEqual(current.startup, startup)
  }

  function runningSessions() {
    return Array.from(records.values()).filter(record => record.running)
  }

  function busy() {
    return pendingWrites > 0 || runningSessions().length > 0
  }

  function reconcileTransport() {
    // 等待已开始的原生写入准备和所有已提交轮次，包括其中尚未处理的审批。
    if (outdated() && !busy()) {
      const { transport } = current
      current = undefined
      transport.close(new AcpHostError(startup ? 'ACP Agent 启动配置已更新。' : '此 ACP Agent 已停用。', 503))
    }
    if (!configuration && !current && pendingWrites === 0) remove()
    changes.dispatchEvent(new Event('change'))
  }

  function setConfiguration(next) {
    configuration = next
    startup = undefined
    if (next && next.enabled !== false) {
      source = acpAgentSource(next)
      const { command, args = [], env = {} } = next
      startup = { command, args, env }
    }
    quota.configure(startup)
    reconcileTransport()
  }

  function connect() {
    assertEnabled()
    if (current) return current.transport
    const transport = openAcpTransport(subprocess, startup, ownerSignal, ({ sessionId, update }) => {
      const session = records.get(sessionId)
      if (session?.transport === transport) session.update(update)
    }, (params, signal) => {
      const session = records.get(params.sessionId)
      if (session?.transport === transport) return session.requestPermission(params, signal)
      return { outcome: { outcome: 'cancelled' } }
    })
    current = { transport, startup }
    transport.signal.addEventListener('abort', () => {
      const retired = current?.transport !== transport
      if (!retired) current = undefined
      for (const session of records.values()) {
        if (session.transport === transport) session.disconnect(transport.signal.reason, retired)
      }
      if (!retired) reconcileTransport()
    }, { once: true })
    return transport
  }

  function session(sessionId, cwd, nativeNew = false) {
    const existing = records.get(sessionId)
    const known = existing?.info ?? discovered.get(sessionId)
    if (known && cwd !== undefined && cwd !== known.cwd) throw new AcpHostError('工作目录与 ACP 会话不匹配。', 409)
    if (existing) return existing
    if (!nativeNew) assertEnabled()
    const created = new AcpSession(known ?? { sessionId, cwd: directory(cwd) }, reconcileTransport)
    records.set(sessionId, created)
    return created
  }

  function listDraining(cwd) {
    const running = runningSessions()
    if (!running.length && !pendingWrites) assertEnabled()
    return { sessions: running.map(record => record.info).filter(info => cwd === undefined || info.cwd === cwd),
      capabilities: {} }
  }

  async function list(cwd, signal) {
    if (!startup) return listDraining(cwd)
    const transport = connect()
    const capabilities = await transport.ready
    if (!startup) return listDraining(cwd)
    const sessions = new Map()
    if (capabilities.sessionCapabilities?.list != null) {
      const cursors = new Set()
      let cursor
      do {
        signal.throwIfAborted()
        const page = await transport.agent.request(methods.agent.session.list, {
          ...(cwd !== undefined && { cwd }), ...(cursor && { cursor }),
        }, { cancellationSignal: signal })
        if (!startup) return listDraining(cwd)
        for (const row of page.sessions) {
          const info = acpSessionInfo(row)
          discovered.set(info.sessionId, info)
          if (!sessions.has(info.sessionId)) sessions.set(info.sessionId, info)
          records.get(info.sessionId)?.updateInfo(info)
        }
        cursor = page.nextCursor
        if (cursors.has(cursor)) throw new AcpHostError('ACP Agent 返回了重复的会话分页游标。')
        if (cursor) cursors.add(cursor)
      } while (cursor)
    }
    for (const record of records.values()) {
      const { sessionId, cwd: sessionCwd } = record.info
      if (sessions.has(sessionId) || (record.created && (cwd === undefined || cwd === sessionCwd))) {
        sessions.set(sessionId, record.info)
      }
    }
    return { sessions: Array.from(sessions.values()), capabilities }
  }

  async function write(signal, operation) {
    assertEnabled()
    // 设置更新后的写入等待旧轮次释放连接，目录和会话观察仍能读取旧进程。
    while (outdated()) {
      await once(changes, 'change', { signal })
      assertEnabled()
    }
    signal.throwIfAborted()
    pendingWrites++
    try {
      return await operation(connect())
    } finally {
      pendingWrites--
      reconcileTransport()
    }
  }

  function create(cwd, signal) {
    return write(signal, async transport => {
      const capabilities = await transport.ready
      signal.throwIfAborted()
      // 一旦发送 session/new，即使浏览器断开也保留 Agent 创建成功的原生会话。
      const response = await transport.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      transport.signal.throwIfAborted()
      const record = session(response.sessionId, cwd, true)
      record.useNewSession(transport, response, capabilities)
      return record.info
    })
  }

  function watch(record) {
    if (!startup) {
      if (!record.running) assertEnabled()
      return
    }
    try {
      Promise.resolve(record.open(connect())).catch(() => { /* 会话状态已经记录协议失败。 */ })
    } catch (error) {
      // spawn 同步错误也要转为会话状态，保留已打开的 SSE。
      record.disconnect(error)
    }
  }

  return { setConfiguration, session, create, list, watch, write, quota: quota.read,
    get drainingSource() { return !startup && busy() ? source : undefined },
  }
}

/** 通过 DSH 同源路由公布 Agent 名称及原生操作。订阅提供 Host 保存的完整列表和解除订阅函数。 */
export function createAcpRuntime(agents, ownerSignal, subprocess, subscribeAgents) {
  const runtimes = new Map()
  let summaries = []
  function setAgents(configurations) {
    if (ownerSignal.aborted) return
    const next = new Map(configurations.map(configuration => [configuration.id, configuration]))
    for (const [id, runtime] of runtimes) {
      if (!next.has(id)) runtime.setConfiguration(undefined)
    }
    for (const [id, configuration] of next) {
      const runtime = runtimes.get(id) ?? createAgent(ownerSignal, subprocess, () => runtimes.delete(id))
      runtimes.set(id, runtime)
      runtime.setConfiguration(configuration)
    }
    summaries = acpAgentMetadata(configurations.filter(configuration => configuration.enabled !== false))
  }
  setAgents(agents)
  if (subscribeAgents && !ownerSignal.aborted) {
    const unsubscribe = subscribeAgents(setAgents)
    if (ownerSignal.aborted) unsubscribe()
    else ownerSignal.addEventListener('abort', unsubscribe, { once: true })
  }

  function agent(id) {
    const runtime = runtimes.get(id)
    if (!runtime) throw new AcpHostError('未找到此 ACP Agent。', 404)
    return runtime
  }

  /** 刷新后继续显示停用来源的在途操作，沿用最后一次启用时的展示信息。 */
  function drainingAgents() {
    const draining = []
    if (ownerSignal.aborted) return draining
    for (const runtime of runtimes.values()) {
      const source = runtime.drainingSource
      if (source) draining.push(source)
    }
    return draining
  }

  function route(path, method, operation) {
    return {
      path: prefix + path, methods: [method], requestBody: 'buffered',
      async fetch(request) {
        const signal = AbortSignal.any([ownerSignal, request.signal])
        try {
          signal.throwIfAborted()
          return await operation(request, signal)
        } catch (error) {
          const failure = publicAcpError(error)
          return json({ error: failure.message }, failure.status)
        }
      },
    }
  }

  const routes = [
    route('agents', 'GET', () => json({ agents: summaries })),
    route('quota', 'GET', async request => {
      const { searchParams } = new URL(request.url)
      return json(await agent(searchParams.get('agentId')).quota())
    }),
    route('sessions', 'GET', async (request, signal) => {
      const query = new URL(request.url).searchParams
      const cwd = query.get('cwd')
      return json(await agent(query.get('agentId')).list(cwd === null ? undefined : directory(cwd), signal))
    }),
    route('watch', 'GET', (request, signal) => {
      const query = new URL(request.url).searchParams
      const source = agent(query.get('agentId'))
      const record = source.session(required(query.get('sessionId'), '缺少 ACP 会话 ID。'), query.get('cwd') ?? undefined)
      source.watch(record)
      return sessionStream(record, signal)
    }),
    route('action', 'POST', async (request, signal) => {
      const { agentId, action, sessionId, cwd, content, requestId, optionId, configId, value } =
        await request.json().catch(() => null) ?? {}
      const source = agent(agentId)
      if (action === 'new') return json({ session: await source.create(directory(cwd), signal) })
      const record = source.session(required(sessionId, '缺少 ACP 会话 ID。'), cwd)
      switch (action) {
        case 'prompt':
          required(requestId, '缺少 ACP 提交 ID。')
          if (!Array.isArray(content) || !content.length
            || content.some(block => typeof block?.type !== 'string')) throw new AcpHostError('缺少有效的 ACP 输入。', 400)
          if (!record.receipt(requestId, content)) {
            await source.write(signal, async transport => {
              await record.open(transport)
              signal.throwIfAborted()
              record.prompt(requestId, content)
            })
          }
          break
        case 'permission':
          record.settlePermission(required(requestId, '缺少 ACP 审批 ID。'), optionId ?? undefined)
          break
        case 'cancel':
          await record.cancel()
          break
        case 'config':
          await source.write(signal, async transport => {
            await record.open(transport)
            await record.configure(required(configId, '缺少 ACP 配置项 ID。'), value)
          })
          break
        default:
          throw new AcpHostError('未知的 ACP 操作。', 400)
      }
      return json({ accepted: true })
    }),
  ]
  return { routes, drainingAgents }
}
