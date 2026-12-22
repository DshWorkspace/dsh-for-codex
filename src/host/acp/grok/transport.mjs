import { randomUUID } from 'node:crypto'
import { grokHome } from './acp-timing.mjs'
import { AcpHostError } from '../errors.mjs'
import { isGrokModel } from '../extensions.mjs'
import { grokApproval } from '../grok-approval.mjs'
import { grokDaemons } from './daemon.mjs'
import { grokHistory } from './history.mjs'
import { attachGrok } from './live.mjs'
import { grokMode, grokModes as modes } from './projection.mjs'
import { readPolicy, setApproval } from './permissions.mjs'

const unavailable = () => new AcpHostError('Grok Agent Host 不支持此操作。', 409)

function modelOption(catalog, currentValue) {
  return { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue,
    options: catalog.models.map(model => ({ value: model.modelId, name: model.displayName || model.modelId })) }
}

function options(catalog, live) {
  const options = [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: modes[live.mode - 1],
    options: modes.map(value => ({ value, name: value === 'default' ? 'Agent' : value[0].toUpperCase() + value.slice(1) })) }]
  if (catalog.models?.length) {
    options.unshift(modelOption(catalog, live.model))
    const model = catalog.models.find(model => model.modelId === live.model)
    const effort = model?.parameters?.find(item => /^(reasoning[_-]?effort|thinking|effort)$/iu.test(item.id))
    if (effort?.options?.length) {
      // 切换模型时请求不带参数，Agent Host 在模型变体上标注默认档位。
      const defaults = model.variants?.find(item => item.isDefaultNonMax)?.parameters
      const current = live.parameters.find(p => p.id === effort.id) ?? defaults?.find(p => p.id === effort.id)
      options.push({ id: effort.id, name: effort.displayName, category: 'thought_level',
        type: 'select', currentValue: current?.value,
        options: effort.options.map(item => ({ value: item.value, name: item.displayName || item.value })) })
    }
  }
  return options
}

function serverConfig(server) {
  const { name, command, args, env, url, headers } = server
  const fields = entries => Object.fromEntries(entries.map(({ name, value }) => [name, value]))
  if (server.type === 'sse') throw new AcpHostError('Grok Agent Host 不支持此 SSE 服务，请使用 ACP。', 409)
  return command ? { name, stdio: { command, args, env: fields(env) } } : { name, http: { url, headers: fields(headers) } }
}

/** 与独立服务共享来源、生命周期和客户端契约。所有原生请求都限定为本机已核对的会话操作。 */
export function openGrokTransport(subprocess, config, owner, directoryChanged) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([owner, lifetime.signal])
  const close = error => lifetime.abort(error)
  const instances = new Map()
  const draftModes = new WeakMap()
  const clientInstanceId = randomUUID()
  const configured = new Map()
  const home = grokHome(config.env)
  const daemonTitles = (config.env.GROK_AGENT_HOST_SESSION_TITLER ?? process.env.GROK_AGENT_HOST_SESSION_TITLER)?.trim() === 'daemon'
  let hosts, policy, catalog
  function changed(peer, row) {
    if (signal.aborted) return
    if (hosts?.main.closed) return close(new AcpHostError('Grok Agent Host 已断开。', 503))
    const live = instances.get(row?.sessionId)
    if (live && live.peer === peer && row.queueRevision !== live.queueRevision) {
      live.queueRevision = row.queueRevision
      void live.refreshQueue().catch(() => {})
    }
    directoryChanged(row?.sessionId)
  }
  async function initialize() {
    policy = await readPolicy(home)
    hosts = await grokDaemons(subprocess, config, signal, changed)
    const { main } = hosts
    await main.call('RegisterAgentHostClient', { clientInstanceId })
    catalog = await main.call('ListModels', {}).catch(error => {
      if (error.code === 'failed_precondition' && error.message === 'listing models needs an access token') {
        throw new AcpHostError('Grok Agent Host 未取得登录凭据，请在启动它的 Grok 客户端核对登录状态。', 503)
      }
      throw error
    })
    catalog.models = catalog.models?.filter(model => isGrokModel(model.modelId))
    return { agentHost: true, loadSession: true, steering: true, grokSessionApproval: true,
      ...(catalog.models?.length && { models: [modelOption(catalog)] }),
      sessionCapabilities: { list: {}, resume: {}, close: {}, title: {}, delete: {}, archive: {}, fork: {}, additionalDirectories: {} },
      promptCapabilities: { image: true, embeddedContext: true } }
  }
  const ready = initialize().catch(error => {
    const reason = error instanceof AcpHostError ? error : new AcpHostError('Grok Agent Host 初始化失败，请核对登录和运行配置。', 503)
    close(reason)
    throw reason
  })
  async function setup(sessionId, peer, value, resuming = false) {
    const params = { sessionId, clientInstanceId }
    if (config.mcpServers?.length) {
      const result = await peer.call('PushAgentHostSessionMcpServers', { ...params, servers: config.mcpServers.map(serverConfig) })
      if (!result.accepted) throw new AcpHostError('Grok 未确认 MCP 配置。', 409)
    }
    const approval = await setApproval(peer, sessionId, clientInstanceId, policy, value ?? policy.initial, resuming)
    configured.set(sessionId, approval)
    return approval
  }

  async function create({ cwd, additionalDirectories = [] }, defaults) {
    const sessionId = randomUUID()
    const sessionOptions = { workspacePaths: [cwd, ...additionalDirectories] }
    await hosts.main.call('CreateSession', { sessionId, sessionOptions, local: {}, clientInstanceId })
    await setup(sessionId, hosts.main, defaults?.[grokApproval.id])
    return { sessionId }
  }
  async function read(info, stop) {
    await ready
    const { sessionId, cwd } = info
    const { peer } = await hosts.locate(sessionId, cwd)
    const { checkpoint } = await peer.call('ReadSession', { sessionId }, stop)
    if (!checkpoint?.conversationState) throw unavailable()
    return grokHistory(peer, sessionId, checkpoint.conversationState, undefined, stop)
  }
  // 手动改名直接作用于当前持有者。自动标题只允许写回原 daemon 上仍未命名的会话。
  async function setTitle(sessionId, cwd, title, origin) {
    const { peer, row } = await hosts.locate(sessionId, cwd)
    if (origin && (peer !== origin || row.title)) return
    return peer.call('SetSessionTitle', { sessionId, title })
  }
  async function attach(record) {
    const { sessionId, cwd } = record.info
    const { peer, row } = await hosts.locate(sessionId, cwd)
    const own = peer === hosts.main && (configured.has(sessionId) || hosts.managed && !row.runningTurnId)
    const client = own ? clientInstanceId : undefined
    const verify = async () => {
      const current = await hosts.locate(sessionId, cwd)
      if (current.peer !== peer) {
        const error = new AcpHostError('Grok 会话已转移，请重新连接后核对。', 409)
        record.disconnect(error)
        throw error
      }
      if (own && !configured.has(sessionId)) live.approval = await setup(sessionId, peer, undefined, true)
    }
    const { state, log, live } = await attachGrok(record, peer, signal, client, verify, record.nativeInputs)
    if (own) live.approval = configured.get(sessionId)
    // Grok 默认由客户端发起拟标题。GetSessionTitle 只返回建议，显式交给 daemon 时不重复请求。
    if (!daemonTitles && record.info.blank && !log.length && !row.title && peer.caps.includes('session_title_query.v2')) {
      live.titleFirstPrompt = async firstPrompt => {
        if (record.info.title) return
        const { title } = await peer.call('Grok.GetSessionTitle', { sessionId, firstPrompt })
        if (!title?.trim() || record.info.title) return
        const written = await setTitle(sessionId, cwd, title, peer)
        if (written && !record.info.title) record.updateInfo({ title })
      }
    }
    // 工作模式随首条消息才交给 daemon。空草稿重新附着时保留网页已选的值。
    if (log.length || !record.info.blank) draftModes.delete(record)
    live.mode = draftModes.get(record) ?? (modes.indexOf(grokMode(state.mode)) + 1 || undefined)
    live.model = row.requestedModel?.modelId || row.modelId || catalog.defaultModelId
    live.parameters = row.requestedModel?.parameters ?? []
    live.configure = async (configId, value) => {
      const option = options(catalog, live).find(item => item.id === configId)
      if (configId === grokApproval.id) {
        if (own && !configured.has(sessionId)) live.approval = await setup(sessionId, peer, value, true)
        else {
          live.approval = await setApproval(peer, sessionId, client, policy, value)
          if (own) configured.set(sessionId, live.approval)
        }
      } else {
        if (!option?.options.some(item => item.value === value)) throw unavailable()
        if (configId === 'mode') {
          live.mode = modes.indexOf(value) + 1
          if (record.info.blank) draftModes.set(record, live.mode)
        } else {
          const modelId = configId === 'model' ? value : live.model
          const parameters = configId === 'model' ? [] : [...live.parameters.filter(p => p.id !== configId), { id: configId, value }]
          await peer.call('SetSessionModel', { sessionId, requestedModel: { modelId, parameters } })
          live.parameters = parameters
          live.model = modelId
        }
      }
      return { configOptions: options(catalog, live) }
    }
    instances.get(sessionId)?.close()
    instances.set(sessionId, live)
    live.signal.addEventListener('abort', () => {
      if (instances.get(sessionId) === live) instances.delete(sessionId)
    }, { once: true })
    return { live, log, configOptions: options(catalog, live),
      availableCommands: peer.localLoop ? [{ name: 'compact' }] : [] }
  }

  async function request(method, params, { cancellationSignal } = {}) {
    await ready
    const { sessionId, cwd, title } = params
    if (method === 'session/list') return { sessions: await hosts.list(cwd, cancellationSignal) }
    if (method === 'session/close') {
      const live = instances.get(sessionId)
      live?.close()
      instances.delete(sessionId)
      if (live?.clientInstanceId && hosts.managed && !live.pending) {
        configured.delete(sessionId)
        await live.peer.call('UnloadSession', { sessionId }).catch(() => {})
      }
      return {}
    }
    if (method === 'session/set_title') return setTitle(sessionId, cwd, title)
    const { peer } = await hosts.locate(sessionId, cwd)
    switch (method) {
      case 'session/archive':
      case 'session/unarchive': return peer.call('SetSessionArchived', { sessionId, archived: method === 'session/archive' })
      case 'session/delete': {
        const result = await peer.call('DeleteSession', { sessionId })
        configured.delete(sessionId)
        return result
      }
      case 'session/pin': return peer.call('SetSessionPinned', { sessionId, pinned: params.value })
      case 'session/unread': return peer.call('SetSessionUnread', { sessionId, unread: params.value })
      case 'session/fork': return peer.call('ForkSession', { sessionId, baseHistoryBlobId: params.baseHistoryBlobId,
        throughTurnId: params.throughTurnId, forkSessionId: randomUUID() })
      case '_session/rewind':
        await peer.call('RewindSession', { sessionId, baseHistoryBlobId: params.cursorId })
        return { rewound: true }
      default: throw unavailable()
    }
  }
  return { ready, signal, close, attach, create, read, agent: { request }, mcpServers: () => [] }
}
