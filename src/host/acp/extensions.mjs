import { methods } from '@agentclientprotocol/sdk'
import { AcpHostError } from './errors.mjs'
import { optionChoices } from '../../shared/acp-presets.js'

const airCapabilities = ['sessionIndex', 'sessionTranscriptText', 'sessionWriterGuard', 'sessionRewind',
  'sessionFailure', 'agentFileChangeReport', 'asyncTasks', 'recommendedValue', 'diffPatch', 'backgroundSubagents']

// 声明的是 DSH 能消费的扩展。终端输出由客户端展示，进程和文件写入仍由 Agent 自己管理。
export const clientCapabilities = {
  session: { configOptions: { boolean: {} }, cursors: {}, notices: {} },
  plan: {}, subagents: {}, elicitation: { form: {}, url: {} },
  _meta: { 'x.ai/userMessageEcho': true, jetbrains: { air: { version: 1, capabilities: airCapabilities } }, terminal_output: true },
}

export function acpCommands(commands = []) {
  return commands.filter(command => command?.name).map(({ name, description, input, _meta, type, skill }) => {
    const isSkill = skill || type === 'skill' || _meta?.jetbrains?.air?.kind === 'skill' || _meta?.kind === 'skill' || _meta?.qualifiedName
    return { name, description, ...(isSkill && { skill: true }), ...(input && { input: { hint: input.hint } }) }
  })
}

/** Grok 的目录还包含 Auto、Composer 和其他厂商。按原生 ID 选择系列，不依赖可编辑的显示名称。 */
export function isGrokModel(id) {
  return /^grok(?:-|$)/iu.test(id)
}

function modelOptions(models, grok) {
  if (!models?.availableModels?.length) return []
  const { currentModelId } = models
  const availableModels = grok ? models.availableModels.filter(item => isGrokModel(item.modelId)) : models.availableModels
  const result = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModelId,
    ...(!grok && { method: 'session/set_model' }),
    options: availableModels.map(({ modelId, name, description }) => ({ value: modelId, name: name || modelId, description })) }]
  const meta = availableModels.find(model => model.modelId === currentModelId)?._meta
  if (grok && meta?.reasoningEfforts?.length) result.push({
    id: 'reasoning_effort', category: 'thought_level', name: 'Effort', type: 'select',
    currentValue: meta.reasoningEffort ?? meta.reasoningEfforts.find(item => item.default)?.id,
    options: meta.reasoningEfforts.map(({ id, value, label, description }) => ({ value: id ?? value, name: label ?? id, description })),
  })
  return result
}

/** Grok 目录广播携带进程默认值。按会话的原生模型刷新可选档位，保留已有的配置 ID 和选择。 */
export function grokSessionModels(models, options) {
  const current = options.find(item => item.category === 'model')
  const updated = modelOptions({ ...models, currentModelId: current?.currentValue ?? models.currentModelId }, true)
  for (const option of updated) {
    const previous = options.find(item => item.category === option.category)
    if (!previous) continue
    option.id = previous.id
    if (optionChoices(option).some(item => item.value === previous.currentValue)) option.currentValue = previous.currentValue
  }
  return updated
}

/** 两代握手统一为 DSH 实际使用的能力。顶层元数据可能包含用户、主机和 MCP 配置，不整体下发。 */
export function acpCapabilities(response) {
  const { protocolVersion, _meta: meta, agentCapabilities = {}, capabilities } = response
  const v2 = protocolVersion === 2
  if (!v2 && protocolVersion !== 1) throw new AcpHostError('ACP Agent 返回了不支持的协议版本。')
  const caps = v2 ? capabilities ?? {} : agentCapabilities
  const result = {}
  const session = v2 ? { list: {}, resume: {}, close: {}, ...caps.session } : caps.sessionCapabilities
  if (session) result.sessionCapabilities = Object.fromEntries(
    ['list', 'resume', 'close', 'delete', 'title', 'fork', 'additionalDirectories', 'subagents', 'status', 'options', 'archive']
      .filter(key => session[key] != null && session[key] !== false).map(key => [key, {}]))
  if (caps.loadSession) result.loadSession = true
  if (v2) result.v2 = true
  const prompt = v2 ? session.prompt : caps.promptCapabilities
  if (prompt) result.promptCapabilities = Object.fromEntries(
    ['image', 'audio', 'embeddedContext', 'video', 'pdf'].filter(key => prompt[key]).map(key => [key, true]))
  const mcp = v2 ? session.mcp : caps.mcpCapabilities
  if (mcp || v2) result.mcpCapabilities = { stdio: !v2 || Boolean(mcp?.stdio), http: Boolean(mcp?.http), sse: !v2 && Boolean(mcp?.sse) }
  if (caps.quota) result.quota = true
  if (caps._meta?.antigravity) result.antigravity = true
  if (meta?.grokShell || caps._meta?.['x.ai/capabilities']) {
    result.grok = true
    result.models = modelOptions(meta?.modelState, true)
    // 旧实现只按客户端广播。1.0.96 是已验证支持通知中 sessionId 的最低版本，
    // 握手未声明独立能力时，未知版本只允许在 session/new 中指定策略。
    const version = meta?.agentVersion
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/u.test(version)
      && version.localeCompare('1.0.96', 'en', { numeric: true }) >= 0) {
      result.grokSessionApproval = true
    }
  }
  if (meta?.availableCommands) result.commands = acpCommands(meta.availableCommands)
  if (meta?.steering?.supported) result.steering = true
  if (caps._meta?.claudeCode?.promptQueueing) result.promptQueueing = true
  if (meta?.sessionRead?.supported) result.sessionRead = true
  const air = meta?.jetbrains?.air
  if (air?.version >= 1 && Array.isArray(air.capabilities)) {
    result.air = air.capabilities.filter(value => typeof value === 'string')
    if (air.goal?.controlMethod === '_session/goal') result.goalActions = air.goal.actions
  }
  if (caps._meta?.claudeCode || (response.agentInfo ?? response.info)?.name === '@agentclientprotocol/claude-agent-acp') result.claude = true
  return result
}

/** 保留标准选项的原生 ID。旧版模式和模型只补缺，不重复显示，不允许 Agent 指定写方法。 */
export function sessionOptions(response, caps, previous = []) {
  const options = (response?.configOptions ?? []).map(({ method, permissionAgent, ...option }) => ({ ...option, id: option.id ?? option.configId }))
  // 标准选项可能按组出现。保留历史会话的实际 currentValue，但它不会成为可选项。
  if (caps.grok) {
    for (const option of options) {
      if (option.type !== 'select' || (option.category !== 'model' && option.id !== 'model')) continue
      option.category = 'model'
      option.options = optionChoices(option).filter(item => isGrokModel(item.value))
    }
  }
  // Grok 实现了 session/set_mode 和 current_mode_update，但会话建立响应不含 modes。
  // 历史的当前值未知时保留空选择，不推断工作模式。
  const modes = response?.modes ?? (caps.grok && !previous.some(item => item.category === 'mode') ? {
    availableModes: [{ id: 'default', name: 'Agent' }, { id: 'plan', name: 'Plan' }, { id: 'ask', name: 'Ask' }],
  } : undefined)
  const fallback = modelOptions(response?.models, caps.grok)
  if (modes?.availableModes?.length) fallback.push({
    id: 'mode', name: 'Mode', type: 'select', category: 'mode', method: 'session/set_mode', currentValue: modes.currentModeId,
    options: modes.availableModes.map(({ id, name, description }) => ({ value: id, name, description })),
  })
  // 已知会话的模型选择优先于连接默认值，不能把默认模型的推理等级套到其他模型。
  if (!response?.models && !options.some(item => item.category === 'model')) {
    const known = previous.filter(item => item.category === 'model' || item.category === 'thought_level')
    fallback.push(...(caps.grok && known.some(item => item.category === 'model') ? known : caps.models ?? []))
  }
  for (const option of [...fallback, ...previous.filter(item => item.method)]) {
    if (!options.some(item => item.id === option.id || item.category === option.category)) options.push(option)
  }
  // 两家把计划与审批放在同一原生选项里。Grok 和未知来源的 mode 仍为工作模式。
  const mode = options.find(option => option.category === 'mode' && option.type === 'select')
  if (mode && (caps.claude || caps.antigravity)) mode.permissionAgent = caps.claude ? 'claude' : 'antigravity'
  else if (!caps.grok && !caps.agentHost) {
    const permission = options.find(option => option.category === 'permission' && option.type === 'select')
    if (permission) permission.permissionAgent = 'acp'
  }
  const model = options.find(option => option.category === 'model')
  if (caps.grok && model?.currentValue && !isGrokModel(model.currentValue)) {
    return options.filter(item => item.category !== 'thought_level')
  }
  return options
}

/** 使用 sessionOptions 已核对的选项选择写入方法，保持 v1、v2 和旧模式的参数格式。 */
export function setSessionOption(transport, sessionId, caps, option, value) {
  if (option.type === 'boolean' ? typeof value !== 'boolean' : typeof value !== 'string') {
    throw new AcpHostError('ACP 配置值类型不符。', 400)
  }
  const grokModel = caps.grok && ['model', 'thought_level'].includes(option.category)
  if ((option.permissionAgent || grokModel) && !optionChoices(option).some(item => item.value === value)) {
    throw new AcpHostError(option.permissionAgent ? '此会话没有对应的权限选项。' : '此 Grok 会话没有对应的模型或推理档位。', 409)
  }
  const method = option.method ?? methods.agent.session.setConfigOption
  const params = method === 'session/set_mode' ? { sessionId, modeId: value }
    : method === 'session/set_model' ? { sessionId, modelId: value }
      : { sessionId, configId: option.id, value, ...(option.type === 'boolean' ? { type: 'boolean' } : caps.v2 && { type: 'id' }) }
  return transport.agent.request(method, params)
}

/** 扩展方法只在对应 Host 操作中选择，未向网页开放任意 JSON-RPC 调用。 */
export function extensionRequest(transport, method, params, signal) {
  signal?.throwIfAborted()
  return transport.agent.request(method, params, { cancellationSignal: signal })
}

/** Grok 同时使用原始结果和 ExtMethodResult，后者有数据时也可能附带部分结果警告。 */
export async function grokRequest(transport, method, params, signal) {
  if (!(await transport.ready).grok) throw new AcpHostError('当前 Agent 不支持此 Grok 操作。', 409)
  const reply = await extensionRequest(transport, '_x.ai/' + method, params, signal)
  if (reply?.error && reply.result == null) throw new AcpHostError('Grok 未能完成操作。')
  return reply && Object.hasOwn(reply, 'result') ? reply.result : reply
}
