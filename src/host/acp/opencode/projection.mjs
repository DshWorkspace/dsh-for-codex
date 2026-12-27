import { createHash } from 'node:crypto'

const requestPrefix = 'msg_dsh_'
const steered = new WeakSet()

export function openCodeRequestId(id) {
  return id.startsWith(requestPrefix) ? id.slice(requestPrefix.length) : id
}

// 直接插话由投递时的元数据标记。排队后转插话只在当前 Host 仍持有该次提交时有确切证据。
export function openCodeSteer(message, submitted) {
  return message.id.startsWith(requestPrefix) && (message.metadata?.['dsh/steer'] === true
    || steered.has(submitted?.get(openCodeRequestId(message.id))))
}

// OpenCode 保存提交时的原始字节。按内容重建仓库引用，必须与同一 DSH_HOME 生成的 URI 完全一致。
// 不读取来源 URI，也不从原生 metadata 接受附件 ID、路径或会话归属。
function storedFile({ name, source, data }, fileLink) {
  if (!fileLink || source?.type !== 'uri' || !name || typeof data !== 'string') return
  const bytes = Buffer.from(data, 'base64')
  const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  try {
    const link = fileLink({ name, bytes: bytes.length, attachmentId })
    if (link.uri === source.uri) return link
  } catch {
    // 其他客户端的文件名可能不符合 DSH 仓库规则，只保留原生显示信息。
  }
}

/** 只有本机已核对的提交保留下载身份。OpenCode 历史里的文件地址和会话引用正文不能直接交给网页。 */
export function openCodeContent(payload, submitted, fileLink) {
  if (submitted) return submitted
  const skills = (payload.skills ?? []).filter(item => !item.mention && item.name).map(item => '/' + item.name)
  const text = [...skills, payload.text].filter(Boolean).join(' ')
  const blocks = text ? [{ type: 'text', text }] : []
  for (const file of payload.files ?? []) {
    if (file.description?.startsWith('dsh-session:')) {
      blocks.push({ type: 'resource', resource: { uri: file.description } })
      continue
    }
    const link = storedFile(file, fileLink)
    if (link) blocks.push(link)
    else if (file.mime?.startsWith('image/') && file.data) blocks.push({ type: 'image', mimeType: file.mime, data: file.data })
    else blocks.push({ type: 'text', text: file.name ? '@' + file.name : '[文件]' })
  }
  return blocks
}

export function openCodeInput(id, payload, time, steer, submitted, delivery, fileLink) {
  const requestId = openCodeRequestId(id)
  const original = submitted?.get(requestId)
  if (original && delivery === 'steer') steered.add(original)
  return { kind: steer ? 'steer' : 'prompt', time, requestId, content: openCodeContent(payload, original, fileLink),
    ...(!steer && { before: id, nativeTurn: id }) }
}

export function openCodeEnvironment({ agent, model }) {
  return { ...(agent && { workMode: agent }), ...(model && { model: model.providerID + '/' + model.id }),
    ...(model?.variant && { effort: model.variant }) }
}

export function openCodeStep(id, message, time) {
  return { id, environment: openCodeEnvironment(message), started: time, parts: new Map(), tools: new Map() }
}

export function compactEntry(time, started, error) {
  return { kind: 'update', time, update: { sessionUpdate: started ? 'auto_compact_started' : 'auto_compact_completed',
    ...(error && { error: openCodeFailure(error, '压缩失败') }) } }
}

/** 同一个 assistant 消息内，推理与正文各自从 ordinal 0 开始。完整帧替换同 ID 分片。 */
export function openCodeText(step, type, ordinal, text, time, chunk = false) {
  const sessionUpdate = (type === 'reasoning' ? 'agent_thought' : 'agent_message') + (chunk ? '_chunk' : '')
  const messageId = step.id + ':' + ordinal
  const modelId = step.environment.model
  return { kind: 'update', time, update: { sessionUpdate, messageId, content: { type: 'text', text },
    ...(modelId && { _meta: { modelId } }) } }
}

// StructuredError.message 与 response.body 可能包含原始 HTTP 请求和凭据。只解释已知错误类别。
const errors = new Map([
  ['permission.rejected', '操作未获批准'], ['provider.auth', '模型服务认证失败'],
  ['provider.rate-limit', '模型服务已限流'], ['provider.quota', '模型服务额度不足'],
  ['provider.timeout', '模型服务超时'], ['provider.transport', '无法连接模型服务'],
  ['provider.invalid-request', '模型服务拒绝请求'], ['provider.no-route', '没有可用的模型服务'],
  ['provider.content-filter', '模型服务拦截了内容'], ['aborted', '操作已中断'],
])

export function openCodeFailure(error, fallback) {
  const status = error?.status
  const http = Number.isInteger(status) && status >= 400 && status <= 599 ? '（HTTP ' + status + '）' : ''
  return (errors.get(error?.type) ?? fallback) + http + '，请在 OpenCode 中查看详情。'
}

/** OpenCode 分列普通输入、缓存读写、可见输出和推理。DSH 的输入与输出各自包含对应子项。 */
export function openCodeResult(steps, start, time, outcome, error) {
  const result = { stopReason: outcome === 'failed' ? 'error' : outcome === 'interrupted' ? 'cancelled' : 'end_turn' }
  if (outcome === 'failed') result.error = openCodeFailure(error, '本轮执行失败')
  if (time >= start) result.durationMs = time - start
  const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let measured = false
  for (const { tokens, firstToken, environment } of steps.values()) {
    if (environment) {
      result.modelCalls = (result.modelCalls ?? 0) + 1
      if (!result.environment) {
        result.environment = environment
        if (firstToken >= start) result.ttftMs = firstToken - start
      }
    }
    if (!tokens) continue
    measured = true
    usage.inputTokens += tokens.input + tokens.cache.read + tokens.cache.write
    usage.outputTokens += tokens.output + tokens.reasoning
    usage.reasoningTokens += tokens.reasoning
    usage.cacheReadTokens += tokens.cache.read
    usage.cacheWriteTokens += tokens.cache.write
  }
  if (measured) result.usage = { ...usage, totalTokens: usage.inputTokens + usage.outputTokens }
  return result
}
