import { once, setMaxListeners } from 'node:events'
import { isAbsolute } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { methods } from '@agentclientprotocol/sdk'
import { json, readJsonBody, requestSignal } from '../json-route.mjs'
import { acpAgentMetadata, acpAgentSource } from '../acp-configuration.mjs'
import { createSubscriptionQuota } from '../subscription-quota.mjs'
import { openGrokTransport } from './grok/transport.mjs'
import { openCodeTransport } from './opencode/transport.mjs'
import { AcpSession } from './session.mjs'
import { AcpHostError, publicAcpError } from './errors.mjs'
import { openAcpTransport } from './transport.mjs'
import { antigravityHome } from './antigravity-history.mjs'
import { createAntigravityCalibration } from './antigravity-calibration.mjs'
import { createAntigravityHubs } from './antigravity-hub.mjs'
import { openAntigravityWeb, webConversations } from './antigravity-web.mjs'

import { watchAntigravitySubagents } from './antigravity-subagents.mjs'
import { sessionStream, watchAcpDirectory } from './session-stream.mjs'
import { waitForRead } from '../../shared/wait-for-read.js'
import { createAcpSchedule } from './schedule.mjs'
import { createAcpHistory } from './history.mjs'
import { invalidateHistorySearch } from './history-catalog.mjs'
import { createAcpReferences, findAcpFile } from './files.mjs'
import { cancelledInteraction } from './interactions.mjs'
import { manageAcpSession } from './management.mjs'
import { promptBlocks } from './turns.mjs'
import { grokRequest } from './extensions.mjs'
import { grokApproval, grokApprovalFlags } from './grok-approval.mjs'

const prefix = '/api/acp/'

function required(value, message) {
  if (typeof value !== 'string' || !value.trim()) throw new AcpHostError(message, 400)
  return value
}

function directory(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new AcpHostError('请选择绝对路径的工作目录。', 400)
  return value
}

function createAgent(ownerSignal, subprocess, remove, changed, service, hubs, fileLink) {
  const records = new Map()
  const discovered = new Map()
  const changes = new EventTarget()
  setMaxListeners(0, changes)
  const directoryChanged = () => changes.dispatchEvent(new Event('directory'))
  let configuration
  let source
  let startup
  let calibration, sampling
  let current
  let pendingWrites = 0
  const history = createAcpHistory({ records, discovered, session, connect, write, ownerSignal, hubs })
  const quota = createSubscriptionQuota(subprocess, ownerSignal, async signal => {
    // 旧轮次可以留在旧进程完成，但其账户数据不能交给新配置。
    if (outdated()) throw new AcpHostError('Agent 启动配置正在切换。', 503)
    const transport = connect()
    await transport.ready
    signal.throwIfAborted()
    return transport.agent.request('_x.ai/billing', {}, { cancellationSignal: signal })
  }, async signal => {
    if (!current || outdated()) return
    const { transport } = current
    if (!(await transport.ready).quota) return
    const status = await transport.agent.request('quota/status', {}, { cancellationSignal: signal })
    // SDK 直接交付响应，通知则逐个异步匹配处理器。等本批推送入库后再结算查询。
    await setImmediate()
    return status
  })

  function assertEnabled() {
    if (!startup) throw new AcpHostError('未找到此 ACP Agent。', 404)
  }

  function outdated() {
    return current && !isDeepStrictEqual(current.startup, startup)
  }

  function runningSessions() {
    return Array.from(records.values()).filter(record => record.busy || record.hasBackgroundTasks)
  }

  function busy() {
    return pendingWrites > 0 || runningSessions().length > 0
  }

  function reconcileTransport() {
    // 等待已开始的原生写入准备和所有已提交轮次，包括其中尚未处理的审批。
    if (outdated() && !busy()) {
      const { transport, enablingWeb } = current
      current = undefined
      transport.close(new AcpHostError(startup ? 'ACP Agent 启动配置已更新。' : '此 ACP Agent 已停用。', 503))
      if (transport.attach || transport.antigravityHome || startup?.connection === 'agent-host' || startup?.connection === 'opencode') {
        // 切到同一会话库的 Web UI 时，已核对的 Hub 会话仍可访问。新连接接替目录监听。
        if (!enablingWeb) discovered.clear()
        for (const record of records.values()) record.created = false
        if (enablingWeb) directoryChanged()
      }
    }
    if (!configuration && !current && pendingWrites === 0 && !hubs.active(source?.id)) remove()
    changes.dispatchEvent(new Event('change'))
    changed?.()
  }

  function setConfiguration(next) {
    const previous = startup
    configuration = next
    startup = undefined
    if (next && next.enabled !== false) {
      source = acpAgentSource(next)
      const { command, args = [], env = {}, connection, mcpServers } = next
      startup = { command, args, env, ...(mcpServers && { mcpServers }),
        ...(connection === 'agent-host' && { connection, profileId: service?.id, sourceId: next.id }),
        ...(connection === 'web-ui' && { connection }),
        ...(connection === 'opencode' && { connection, scrubbedParentEnv: service.scrubbedParentEnv }) }
    }
    if (source) hubs.configure(source.id, startup)
    if (!isDeepStrictEqual(previous, startup)) {
      sampling?.abort()
      calibration = undefined
      if (startup?.connection === 'web-ui' && service?.directory) {
        sampling = new AbortController()
        calibration = createAntigravityCalibration(service.directory, source.id, startup, AbortSignal.any([ownerSignal, sampling.signal]))
      }
    }
    const hasQuota = (source?.brand && source.brand !== 'opencode') || (current?.quota && !outdated())
    quota.configure(hasQuota ? startup : undefined, calibration?.clear)
    if (outdated()) for (const record of records.values()) record.pauseQueue()
    if (current?.transport.antigravityHome && !current.startup.connection) {
      // 旧进程只保留已接收的操作。目录和历史立即按 Web 模式读取，避免旧 ACP 缓存漏掉新会话，
      // 或在正文尚未落盘时为观察者发起 session/load。切回 ACP 时恢复原目录。
      const { transport } = current
      current.enablingWeb = isDeepStrictEqual({ ...current.startup, connection: 'web-ui' }, startup)
      transport.catalog = current.enablingWeb ? cwd => webConversations(transport.antigravityHome, cwd) : undefined
    }
    reconcileTransport()
  }

  function connect() {
    assertEnabled()
    if (current) return current.transport
    const children = new Map()
    const creating = new Map()
    function notify(method, params) {
      if (!params) return
      if (method === 'quota/status_update') return current?.transport === transport && !outdated() && quota.observe(params)
      const { sessionId } = params
      const parent = children.get(sessionId) ?? sessionId
      let update = params.update
      if (method === '_x.ai/queue/changed') update = { ...params, sessionUpdate: 'queue_changed' }
      if (method === '_x.ai/session/interjection') update = { ...params, sessionUpdate: 'interjection' }
      if (method === '_x.ai/models/update') {
        for (const item of records.values()) {
          if (item.transport === transport) item.modelsChanged(params.modelState ?? params)
        }
        return
      }
      if (update?.sessionUpdate === 'subagent_update' && update.sessionId) children.set(update.sessionId, parent)
      if (update?.sessionUpdate === 'subagent_spawned' && update.subagentSessionId) children.set(update.subagentSessionId, parent)
      if (parent !== sessionId && update) update = { ...update, childSessionId: sessionId }
      if (history.notify(transport, method, { ...params, sessionId: parent, update })) return
      const record = records.get(parent)
      if (method === 'elicitation/complete') {
        if (record?.transport === transport) record.completeElicitation(params.elicitationId)
        return
      }
      if (!update?.sessionUpdate) return
      if (record?.transport === transport) {
        record.update(update)
        if (outdated() && !record.busy) reconcileTransport()
      } else if (current?.creating) {
        // 命令或配置可能先于 session/new 回执到达，按原生 ID 暂存至对应新会话登记。
        if (!creating.has(parent)) creating.set(parent, [])
        creating.get(parent).push(update)
      }
    }
    const permission = (method, params, signal) => {
      const session = records.get(children.get(params?.sessionId) ?? params?.sessionId)
      if (session?.transport === transport) return session.requestPermission(method, params, signal)
      return cancelledInteraction(method)
    }
    const native = startup.connection === 'agent-host' ? openGrokTransport.bind(null, subprocess)
      : startup.connection === 'opencode' ? openCodeTransport : undefined
    const transport = native
      ? native(startup, ownerSignal, id => {
        invalidateHistorySearch(transport, id)
        directoryChanged()
      }, fileLink?.bind(null, source.id))
      : (startup.connection === 'web-ui' ? openAntigravityWeb : openAcpTransport)(
        subprocess, startup, ownerSignal, notify, permission)
    current = { transport, startup, creating: 0, updates: creating }
    if (transport.antigravityHome) void transport.ready.then(caps => {
      if (caps.antigravity && !transport.signal.aborted) {
        watchAntigravitySubagents(transport.antigravityHome, transport.signal, directoryChanged, Boolean(transport.catalog))
      }
    }, () => {})
    // 自定义来源只在当前连接声明支持时启用额度。未声明时沿用无额度、无重试的响应。
    if (!source.brand || source.brand === 'opencode' && !native) void transport.ready.then(caps => {
      if (caps.quota && current?.transport === transport && !outdated()) {
        current.quota = true
        quota.configure(startup)
      }
    }, () => {})
    transport.signal.addEventListener('abort', () => {
      const retired = current?.transport !== transport
      if (!retired) {
        current = undefined
        if (!source.brand || source.brand === 'opencode') quota.configure(undefined)
      }
      for (const session of records.values()) {
        if (session.transport !== transport) continue
        session.disconnect(transport.signal.reason, retired)
        // 不支持主动关闭的来源只在连接断开后才有机会回收已加载的正文。
        history.releaseWhenIdle(session)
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
    const created = new AcpSession(known ?? { sessionId, cwd: directory(cwd) }, reconcileTransport, directoryChanged)
    records.set(sessionId, created)
    return created
  }

  function listDraining(cwd) {
    const running = [...runningSessions().map(record => record.catalogInfo), ...hubs.draining(source?.id)]
    if (!running.length && !pendingWrites && !hubs.active(source?.id)) assertEnabled()
    return { sessions: running.filter(info => cwd === undefined || info.cwd === cwd),
      capabilities: {} }
  }

  async function list(cwd, signal, localWeb = false) {
    if (!startup) return listDraining(cwd)
    const transport = connect()
    if (!localWeb && transport.activate) await transport.activate()
    const capabilities = await waitForRead(transport.ready, signal)
    if (!startup) return listDraining(cwd)
    const sessions = new Map()
    const rows = await history.list(transport, cwd, signal)
    const pending = startup && transport.pendingInteractions && await transport.pendingInteractions(rows, signal)
    if (!startup) return listDraining(cwd)
    for (const row of rows) sessions.set(row.sessionId, row)
    for (const record of records.values()) {
      const { sessionId, cwd: sessionCwd } = record.info
      if (transport.attach && !sessions.has(sessionId) && (capabilities.opencode || !record.info.blank)) continue
      if (sessions.has(sessionId) || (record.created && (cwd === undefined || cwd === sessionCwd))) {
        sessions.set(sessionId, record.catalogInfo)
      }
    }
    const rowsForClient = Array.from(sessions.values(), row => {
      const webWaiting = !row.parentId && pending?.get(row.sessionId)
      return webWaiting ? { ...row, webWaiting } : hubs.catalogInfo(transport.antigravityHome, row, localWeb && source.id)
    })
    return { sessions: rowsForClient, capabilities }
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

  function create(cwd, signal, additionalDirectories, defaults) {
    return write(signal, async transport => {
      if (transport.activate) await transport.activate()
      const capabilities = await transport.ready
      signal.throwIfAborted()
      // 一旦发送 session/new，即使浏览器断开也保留 Agent 创建成功的原生会话。
      const input = { cwd, mcpServers: transport.mcpServers(capabilities) }
      const approval = capabilities.grok ? defaults?.[grokApproval.id] : undefined
      if (capabilities.grok) input._meta = { askUserQuestion: true,
        ...(approval !== undefined && grokApprovalFlags(approval)) }
      if (additionalDirectories?.length) {
        if (!capabilities.sessionCapabilities?.additionalDirectories) throw new AcpHostError('Agent 不支持附加目录。', 409)
        input.additionalDirectories = additionalDirectories.map(directory)
      }
      const connection = current
      connection.creating++
      try {
        const response = transport.create ? await transport.create(input, defaults)
          : await transport.agent.request(methods.agent.session.new, input)
        transport.signal.throwIfAborted()
        const record = session(response.sessionId, transport.create ? response.cwd ?? cwd : cwd, true)
        if (input.additionalDirectories) record.info.additionalDirectories = input.additionalDirectories
        if (transport.attach) {
          record.created = true
          record.info.blank = true
          await record.open(transport)
        } else record.useNewSession(transport, response, capabilities, approval)
        for (const update of connection.updates.get(response.sessionId) ?? []) record.update(update)
        if (defaults) await record.applyDefaults(defaults)
        // 原生新建时就已附着，客户端可能在收到会话 ID 之前离开。
        if (transport.attach) history.releaseWhenIdle(record)
        return record.info
      } finally {
        if (!--connection.creating) connection.updates.clear()
      }
    })
  }

  function watch(record, signal, web) {
    if (!startup) {
      if (!record.busy && !record.hasBackgroundTasks) assertEnabled()
      return
    }
    try {
      void history.watch(record, signal, web && startup.connection === 'web-ui').catch(error => {
        if (signal.aborted) return
        // 重连握手可能早于 record.open 失败。已断开的可恢复会话也必须结束本次流，
        // 否则浏览器只会收到心跳，再也等不到下一次附着。
        const { status } = record.snapshot
        if (status === 'opening' || (status === 'unavailable' && !record.transport && error?.status === 503)) {
          record.disconnect(error)
        }
      })
    } catch (error) {
      // spawn 同步错误也要转为会话状态，保留已打开的 SSE。
      record.disconnect(error)
    }
  }

  async function readQuota(web) {
    const current = calibration
    const snapshot = await quota.read()
    if (!web || !current || current !== calibration) return snapshot
    const rates = await current(snapshot)
    return current === calibration ? { ...snapshot, rates } : quota.read()
  }

  return { setConfiguration, session, changes, create, list, watch, write, history, quota: readQuota,
    get home() { return current?.transport.antigravityHome ?? (startup && antigravityHome(startup)) },
    openHub(id, cwd, signal) {
      if (!startup) return hubs.resume(source?.id, id, cwd, signal)
      // Hub 独立启动。旧 ACP 收尾期间，由占用表保护具体会话。
      if (outdated() && !current.enablingWeb) {
        throw new AcpHostError('来源仍在处理上一次配置的任务。请等原任务结束后重新连接。', 409)
      }
      return hubs.open(source.id, id, cwd, signal)
    },
    hubChanged() {
      changes.dispatchEvent(new Event('directory'))
      reconcileTransport()
    },
    inputs(request, signal) {
      assertEnabled()
      if (!current || outdated()) throw new AcpHostError('ACP 来源连接已变化。', 503)
      return history.inputs(current.transport, request, signal)
    },
    info: id => startup && (records.get(id)?.created || discovered.has(id)) ? records.get(id)?.info ?? discovered.get(id) : undefined,
    snapshot: id => startup && (records.get(id)?.created || discovered.has(id)) ? records.get(id)?.snapshot : undefined,
    // 暂停的队列仍需等待下一次显式操作，但不能阻挡原有的启动参数切换。
    get active() { return busy() || hubs.active(source?.id) || Array.from(records.values()).some(record => record.hasQueue) },
    get drainingSource() { return !startup && (busy() || hubs.active(source?.id)) ? source : undefined },
  }
}

/** 通过 DSH 同源路由公布 Agent 名称及原生操作。订阅提供 Host 保存的完整列表和解除订阅函数。 */
export function createAcpRuntime(agents, ownerSignal, subprocess, subscribeAgents, referenceTools, changed, service) {
  const runtimes = new Map()
  const hubs = createAntigravityHubs(subprocess, ownerSignal,
    (home, id) => Array.from(runtimes.values()).some(source => source.home === home && source.history.writing(id)),
    hub => {
      for (const [id, source] of runtimes) {
        if (id === hub.source || source.home === hub.home) source.hubChanged()
      }
    })
  let summaries = []
  function setAgents(configurations) {
    if (ownerSignal.aborted) return
    const next = new Map(configurations.map(configuration => [configuration.id, configuration]))
    for (const [id, runtime] of runtimes) {
      if (!next.has(id)) runtime.setConfiguration(undefined)
    }
    for (const [id, configuration] of next) {
      const runtime = runtimes.get(id) ?? createAgent(ownerSignal, subprocess, () => runtimes.delete(id),
        changed, service, hubs, referenceTools?.fileLink)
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
      async fetch(request, verifiedFiles) {
        const signal = requestSignal(request, ownerSignal)
        try {
          signal.throwIfAborted()
          return await operation(request, signal, verifiedFiles)
        } catch (error) {
          const failure = publicAcpError(error)
          return json({ error: failure.message, code: failure.code }, failure.status)
        }
      },
    }
  }

  const workspace = (agentId, sessionId) => runtimes.get(agentId)?.info(sessionId)?.cwd
  const snapshot = (agentId, sessionId) => runtimes.get(agentId)?.snapshot(sessionId)
  const files = createAcpReferences(workspace, ownerSignal, snapshot, referenceTools, agent)
  const routes = [
    ...files.routes,
    route('agents', 'GET', () => json({ agents: summaries })),
    route('quota', 'GET', async request => {
      const { searchParams } = new URL(request.url)
      return json(await agent(searchParams.get('agentId')).quota(searchParams.get('web') === '1'))
    }),
    route('sessions', 'GET', async (request, signal) => {
      const query = new URL(request.url).searchParams
      const cwd = query.get('cwd')
      return json(await agent(query.get('agentId')).list(cwd === null ? undefined : directory(cwd), signal, query.get('web') === '1'))
    }),
    route('hub', 'POST', async (request, signal) => {
      const { agentId, sessionId, cwd, view } = await readJsonBody(request) ?? {}
      const source = agent(agentId)
      required(sessionId, '缺少 Antigravity 会话 ID。')
      if (view !== undefined) {
        const session = await hubs.track(agentId, view, sessionId)
        source.history.remember(session)
        return json({ session })
      }
      return source.openHub(sessionId, directory(cwd), signal)
    }),
    route('watch', 'GET', (request, signal) => {
      const query = new URL(request.url).searchParams
      const source = agent(query.get('agentId'))
      if (query.get('catalog') === '1') return watchAcpDirectory(source.changes, signal)
      const record = source.session(required(query.get('sessionId'), '缺少 ACP 会话 ID。'), query.get('cwd') ?? undefined)
      const watch = new AbortController()
      source.watch(record, AbortSignal.any([signal, watch.signal]), query.get('web') === '1')
      return sessionStream(record, signal, () => watch.abort(), query.get('delta') === '1', query.get('anchors') === '1')
    }),
    route('action', 'POST', async (request, signal, verifiedFiles) => {
      const body = await readJsonBody(request) ?? {}
      const { agentId, action, sessionId, cwd, content, requestId, optionId, configId, value } = body
      const source = agent(agentId)
      if (action === 'new') return json({ session: await source.create(directory(cwd), signal, body.additionalDirectories, body.defaults) })
      const prepare = blocks => files.references(agentId, sessionId, blocks, source.snapshot(sessionId)?.capabilities ?? {}, signal)
      if (source.history.handles(action)) return json(await source.history.action(body, signal, prepare))
      if (action === 'options' && !source.info(sessionId)) throw new AcpHostError('找不到此 Agent 的会话。', 404)
      const record = source.session(required(sessionId, '缺少 ACP 会话 ID。'), cwd)
      if (record.info.parentId) throw new AcpHostError('子会话仅支持查看历史。', 409)
      switch (action) {
        case 'pin':
        case 'unread':
          if (!source.info(sessionId) || typeof value !== 'boolean') throw new AcpHostError('无法修改会话标记。', 409)
          return json(await source.write(signal, async transport => {
            const caps = await transport.ready
            if (caps.opencode && action === 'unread' && !value && Number.isFinite(body.idle)) {
              // 回退、重发和另一端的下一轮都可能替换空闲边界。过期回执直接失效，
              // 也不向页面回传可能晚于新快照抵达的旧会话摘要。
              if (body.idle !== record.info.idle || record.info.running) return { accepted: false }
              const accepted = await transport.agent.request('session/view', { sessionId, idle: body.idle, cwd: record.info.cwd })
              if (accepted && body.idle === record.info.idle) record.updateInfo({ readThrough: body.idle })
              return { accepted }
            }
            if (!caps.agentHost) throw new AcpHostError('此来源不支持原生标记。', 409)
            await transport.agent.request('session/' + action, { sessionId, value })
            record.updateInfo({ [action === 'pin' ? 'pinned' : 'unread']: value })
            return { session: record.info }
          }))
        case 'prompt':
          required(requestId, '缺少 ACP 提交 ID。')
          if (!Array.isArray(content) || !content.length
            || content.some(block => typeof block?.type !== 'string')) throw new AcpHostError('缺少有效的 ACP 输入。', 400)
          if (!record.receipt(requestId, content)) {
            await source.history.use(record, signal, async () => {
              signal.throwIfAborted()
              // 回执签名由持有附件仓库的插件校验，可信链接与网页正文分开发送。先查去重，再核对归属。
              const resolve = (id, nativeId, receipt) => workspace(id, nativeId) && verifiedFiles?.get(receipt)
              const blocks = await promptBlocks(content, record.capabilities, { ...files, resolve }, agentId, sessionId, signal)
              signal.throwIfAborted()
              await record.prompt(requestId, blocks, body.mode === 'steer' ? 'steer' : 'queue', content)
            })
          }
          break
        case 'permission': {
          const result = await record.settlePermission(required(requestId, '缺少 ACP 审批 ID。'), optionId ?? undefined, body.answer)
          return json(result ?? { accepted: true })
        }
        case 'cancel':
          await record.cancel()
          break
        case 'queue':
        case 'manage':
        case 'goal':
        case 'status':
          if (action === 'manage' && !record.transport && ['skills', 'worktrees', 'plugins'].includes(body.input?.operation)) {
            if (!source.info(sessionId)) throw new AcpHostError('找不到会话。', 404)
            return json(await source.write(signal, async transport =>
              manageAcpSession({ info: record.info, transport, capabilities: await transport.ready,
                snapshot: record.snapshot }, body.input, signal)))
          }
          return json(await source.history.use(record, signal, async transport => {
            const caps = record.capabilities
            if (action === 'manage') return manageAcpSession(record, body.input, signal)
            if (action === 'queue') await record.changeQueue(body.itemId, body.change, prepare)
            if (action === 'goal') {
              if (!['set', 'clear'].includes(body.operation) || !caps.goalActions?.includes(body.operation)) {
                throw new AcpHostError('Agent 未提供此目标操作。', 409)
              }
              const objective = body.operation === 'set' ? required(body.objective, '请输入目标。') : undefined
              await record.changeGoal(body.operation, objective)
            }
            if (action === 'status' && caps.agentHost) {
              const live = record.nativeSession
              return { model: live.model, context: live.context }
            }
            if (action === 'status' && caps.opencode) return record.nativeSession.status(signal)
            if (action === 'status' && caps.grok) {
              const [info, usage, changes] = await Promise.all(['session/info', 'session/usage', 'hunk-tracker/get-hunks']
                .map(method => grokRequest(transport, method, { sessionId,
                  ...(method === 'hunk-tracker/get-hunks' && { source: 'agent' }) }, signal).catch(() => undefined)))
              const hunks = changes?.hunks?.map(({ path, oldText, newText }) => ({ path, oldText, newText }))
              return { model: info?.model ?? info?.currentModelId, usage: usage?.usage, hunks,
                context: info?.context && { used: info.context.used, total: info.context.total } }
            }
            return { accepted: true }
          }))
        case 'options':
          // 用户主动读取模型或权限才连接只读历史。复用写入前的终端占用检查，选项仍只走会话流。
          return json(await source.history.use(record, signal, () => ({ revision: record.revision })))
        case 'config':
          await source.history.use(record, signal, async () => {
            await record.configure(required(configId, '缺少 ACP 配置项 ID。'), value)
          })
          break
        default:
          throw new AcpHostError('未知的 ACP 操作。', 400)
      }
      return json({ accepted: true })
    }),
  ]
  return { routes, drainingAgents, workspace, snapshot, setAgents,
    inputs: (request, signal) => agent(request.agentId).inputs(request, signal),
    get active() { return Array.from(runtimes.values()).some(runtime => runtime.active) },
    lookupFile: (id, sessionId, attachmentId, name) => findAcpFile(snapshot(id, sessionId), id, sessionId, attachmentId, name),
    schedule: createAcpSchedule({ agent, ownerSignal, files }),
  }
}
