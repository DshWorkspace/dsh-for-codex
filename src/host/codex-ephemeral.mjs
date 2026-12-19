import { EventEmitter, once } from 'node:events'
import { isAbsolute } from 'node:path'
import { json } from './json-route.mjs'
import { openCodexReader, withCodexReader } from './app-server.mjs'
import { createCodexCapabilityRoute, invalidCapabilityRequest, requiredValue } from './codex-capability-route.mjs'
import { codexModelOption, readVisibleProviderModels } from './models.mjs'
import { tokenUsage } from './rollout-usage.mjs'

const readOnly = ':read-only'
const maxPromptBytes = 64_000
const defaultMaxOutputChars = 16_384

// 临时元数据推理仅接收不可信文本并输出结构化 JSON，禁用一切工具、工作区与扩展能力。
const disabledFeatures = [
  'apps', 'code_mode', 'code_mode_only', 'context_management', 'current_time_reminder', 'deferred_executor',
  'enable_fanout', 'goals', 'hooks', 'image_generation', 'memories', 'multi_agent', 'multi_agent_v2', 'plugins',
  'request_permissions_tool', 'shell_snapshot', 'shell_tool', 'standalone_web_search', 'token_budget',
  'tool_suggest', 'unified_exec', 'view_image',
]
const disabledConfig = {
  ...Object.fromEntries(disabledFeatures.map(name => [`features.${name}`, false])),
  'cloud.skills.enabled': false,
  'skills.include_instructions': false,
  'tools.experimental_request_user_input.enabled': false,
  'tools.update_plan.enabled': false,
  web_search: 'disabled',
}

/**
 * 在 Codex App Server 上启动一次临时只读无工具结构化推理并解析 JSON 响应。
 * 无论成功、超时还是中断，都会在退出前中断未完成轮次并退订临时线程。
 */
export async function runEphemeralStructured(socketPath, options, ownerSignal) {
  const {
    cwd, provider, model, reasoningEffort, prompt, outputSchema,
    threadSource = 'thread_title', timeoutMs = 30_000, maxOutputChars = defaultMaxOutputChars, beforeRequest,
  } = options
  const events = new EventEmitter()
  let threadId, turnId, completed, answer, usage
  const connectTimeout = Math.max(timeoutMs + 30_000, 60_000)
  const connection = await openCodexReader(socketPath, AbortSignal.timeout(connectTimeout), ({ id, method, params }) => {
    if (id !== undefined || !threadId || params?.threadId !== threadId) return
    if (method === 'item/completed' && params.item.type === 'agentMessage' && params.item.phase !== 'commentary') {
      answer = params.item.text
    } else if (method === 'thread/tokenUsage/updated' && options.capture) {
      usage = params
    } else if (method === 'turn/completed') {
      completed = params.turn
      events.emit('completed', completed)
    }
  })
  const request = connection.request
  try {
    const { config } = await request('config/read', { cwd, includeLayers: false })
    ownerSignal?.throwIfAborted()
    if (!config) return
    const mcp_servers = Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [name, { enabled: false }]))
    const started = await request('thread/start', {
      cwd, model, modelProvider: provider, ephemeral: true, threadSource,
      permissions: readOnly, approvalPolicy: 'never', runtimeWorkspaceRoots: [], environments: [], dynamicTools: [],
      selectedCapabilityRoots: [], config: { ...disabledConfig, mcp_servers },
    })
    threadId = started.thread.id
    if (!started.thread.ephemeral || started.sandbox?.type !== 'readOnly' || started.approvalPolicy !== 'never') return
    if ((started.model && started.model !== model) || (started.modelProvider && started.modelProvider !== provider)) return
    ownerSignal?.throwIfAborted()
    if (beforeRequest) await beforeRequest()
    ownerSignal?.throwIfAborted()
    const { turn } = await request('turn/start', {
      threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      permissions: readOnly, runtimeWorkspaceRoots: [], outputSchema,
      ...(reasoningEffort !== undefined && { effort: reasoningEffort }),
    })
    turnId = turn.id
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = ownerSignal ? AbortSignal.any([timeout, ownerSignal]) : timeout
    if (!completed) await Promise.race([once(events, 'completed', { signal }), connection.closed])
    if (completed?.id !== turnId || completed.status !== 'completed' || typeof answer !== 'string' || answer.length > maxOutputChars) return
    return JSON.parse(answer)
  } finally {
    // 通知可能早于 turn/start 的响应。全新临时线程只有这一轮，取最终累计快照，不累加重复通知。
    if (options.capture && turnId) {
      if (typeof answer === 'string' && answer.length <= maxOutputChars) options.capture.text = answer
      const total = usage?.turnId === turnId && usage.tokenUsage?.total
      if (total) options.capture.usage = tokenUsage({
        input_tokens: total.inputTokens, cached_input_tokens: total.cachedInputTokens,
        cache_write_input_tokens: total.cacheWriteInputTokens, output_tokens: total.outputTokens,
        reasoning_output_tokens: total.reasoningOutputTokens,
      })
    }
    if (turnId && !completed) await request('turn/interrupt', { threadId, turnId }).catch(() => {})
    if (threadId) await request('thread/unsubscribe', { threadId }).catch(() => {})
    connection.close()
  }
}

/** 供同 Profile Host 插件复用的 Codex 临时只读无工具结构化推理接口。 */
export function createAuxiliaryStructuredRoute(socketPath, ownerSignal) {
  return createCodexCapabilityRoute('auxiliary-structured', ownerSignal, undefined, async (body, signal) => {
    const { cwd, provider, model, reasoningEffort, prompt, outputSchema } = body
    if (!requiredValue(cwd) || !isAbsolute(cwd)) throw invalidCapabilityRequest('缺少有效的工作目录。')
    if (!requiredValue(provider) || !requiredValue(model)) throw invalidCapabilityRequest('请选择有效的提供商和模型。')
    if (!requiredValue(prompt) || Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) {
      throw invalidCapabilityRequest('提示内容为空或超出长度限制。')
    }
    if (!outputSchema || typeof outputSchema !== 'object' || Array.isArray(outputSchema)) {
      throw invalidCapabilityRequest('缺少有效的结构化输出约束。')
    }
    if (reasoningEffort !== undefined && !requiredValue(reasoningEffort)) {
      throw invalidCapabilityRequest('思考强度参数无效。')
    }
    const timeoutMs = Number.isInteger(body.timeoutMs) ? Math.min(Math.max(body.timeoutMs, 5_000), 60_000) : 30_000
    const option = await withCodexReader(socketPath, signal, async rpc => {
      const entry = (await readVisibleProviderModels(rpc, provider)).find(item => item.model === model)
      return entry && codexModelOption(entry)
    })
    if (!option) throw invalidCapabilityRequest('所选模型不在 Codex 目录中。')
    if (reasoningEffort !== undefined && !option.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
      throw invalidCapabilityRequest('所选思考强度不受当前模型支持。')
    }
    const capture = body.capture === true ? {} : undefined
    try {
      const data = await runEphemeralStructured(socketPath, {
        cwd, provider, model, reasoningEffort, prompt, outputSchema, capture,
        threadSource: 'thread_title', timeoutMs,
      }, signal)
      if (data === undefined) return json({ error: 'Codex 临时结构化推理未返回有效结果。', capture }, 502)
      return { data, provider, model, capture, ...(reasoningEffort !== undefined && { reasoningEffort }) }
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: '模型未返回有效的 JSON 响应。', capture }, 502)
      if (timedOut(error, signal)) return json({ error: '临时结构化推理已取消或超时。', capture }, 504)
      throw error
    }
  }, (error, signal) => {
    // events.once 把内部计时器的 TimeoutError 包在 AbortError.cause 中。
    if (timedOut(error, signal)) {
      return json({ error: '临时结构化推理已取消或超时。' }, 504)
    }
    return json({ error: error?.message || '无法调用 Codex 临时推理服务。' }, 503)
  })
}

function timedOut(error, signal) {
  return signal.aborted || error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError'
}
