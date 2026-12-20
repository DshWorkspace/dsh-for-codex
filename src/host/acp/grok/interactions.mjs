import { isDeepStrictEqual } from 'node:util'
import { AcpHostError } from '../errors.mjs'
import { mcpAuth } from './mcp-login.mjs'
import { acpInteraction, questionForm } from '../interactions.mjs'

const choices = [
  { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
  { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
]

// 选项和校验都由 ACP 审批卡提供。原生执行审批与交互查询的回包格式不同。
function approval(toolCall, description, verdict) {
  const card = acpInteraction('session/request_permission', { toolCall, description, options: choices })
  return { view: card.view, answer(id) {
    const { optionId } = card.answer(id).outcome
    return verdict(optionId === 'allow', optionId == null)
  } }
}

function execution({ operation, toolCallId, hookToolName }) {
  const kind = ['shell', 'read', 'write', 'delete', 'mcp', 'task', 'tool'].find(key => operation?.[key])
  if (!kind) return
  const detail = operation[kind]
  const { path, reason, hookAsk, toolName } = detail
  const title = hookToolName || toolName || kind
  let rawInput
  switch (kind) {
    case 'shell': rawInput = { command: detail.command, cwd: detail.workingDirectory }; break
    case 'mcp': rawInput = { server: detail.name || detail.providerIdentifier, tool: toolName,
      title: detail.toolTitle, args: detail.args, destructive: detail.destructiveHint }; break
    case 'task': rawInput = { description: detail.description }; break
    case 'tool': rawInput = { title: detail.title, tool: toolName }; break
    default: rawInput = { path }
  }
  const toolCall = { toolCallId, title, rawInput }
  if (kind === 'write') {
    toolCall.content = [{ type: 'diff', path, oldText: detail.before, newText: detail.after }]
    if (detail.before == null && detail.after == null) rawInput.diff = detail.diffString
  }
  return approval(toolCall, reason || hookAsk?.reason || detail.smartModeApprovalReason,
    approved => ({ execApproval: { approved } }))
}

// 只有明确表示「请求许可」的查询才能从这里发出 approved。认证和执行结果另行核对。
function queryApproval(request, type, name, rawInput, reason) {
  const { args, toolCallId } = request
  const tool = { toolCallId: toolCallId ?? args.toolCallId, title: 'Grok · ' + name, rawInput }
  return approval(tool, reason, (allow, cancelled) => {
    const approved = type === 'generateImageRequestResponse' ? { description: args.description } : {}
    // 搜索的 ApprovalDecline 区分 REJECTED (1) 和 DISMISSED (2)。
    const rejected = type === 'webSearchRequestResponse' ? { decline: cancelled ? 2 : 1 } : {}
    return { [type]: allow ? { approved } : { rejected } }
  })
}

function questions({ title, questions }) {
  const form = questionForm({ questions: questions.map(q =>
    ({ question: q.prompt, options: q.options, multiSelect: q.allowMultiple })) }, true)
  const card = acpInteraction('elicitation/create', { ...form, serverName: 'Grok', message: title })
  return { view: card.view, answer(id, submitted) {
    const { action, content } = card.answer(id, submitted)
    const answers = action === 'accept' && questions.map((q, index) => {
      const value = content['q' + index]
      return { questionId: q.id, selectedOptionIds: Array.isArray(value) ? value : value == null ? [] : [value],
        freeformText: content['note' + index]?.trim() }
    })
    return { askQuestionInteractionResponse: { result: answers ? { success: { answers } } : { rejected: {} } } }
  } }
}

function plan(planContent) {
  const card = acpInteraction('_x.ai/exit_plan_mode', { planContent })
  return { view: card.view, answer(id, submitted) {
    const response = card.answer(id, submitted)
    const result = response.outcome === 'approved' ? { success: {} } : { error: { error: response.feedback || 'Plan declined' } }
    return { createPlanRequestResponse: { result } }
  } }
}

function elicitation({ serverName, elicitation, url }) {
  // 损坏的单条 schema 交给现有的不可提交表单处理，保留拒绝和取消，不中断整个会话流。
  let requestedSchema
  if (!url && elicitation?.requestedSchemaJson) {
    try { requestedSchema = JSON.parse(elicitation.requestedSchemaJson) } catch {}
  }
  const card = acpInteraction('elicitation/create', { serverName: serverName || 'Grok', message: elicitation?.message,
    ...(url ? { mode: 'url', url: url.url } : { mode: 'form', requestedSchema }) })
  return { view: card.view, answer(id, submitted) {
    const { action, content } = card.answer(id, submitted)
    return { mcpElicitation: { action: { accept: 1, decline: 2, cancel: 3 }[action], content } }
  } }
}

function queryCard(live, type, request) {
  const args = request?.args
  switch (type) {
    case 'webSearchRequestQuery':
      if (args?.searchTerm) return queryApproval(request, 'webSearchRequestResponse', request.xSearch ? 'XSearch' : 'WebSearch',
        { query: args.searchTerm }, request.hookApprovalRequirement?.reason)
      break
    case 'webFetchRequestQuery':
      if (args?.url) return queryApproval(request, 'webFetchRequestResponse', 'WebFetch', { url: args.url })
      break
    case 'switchModeRequestQuery':
      if (args?.targetModeId) return queryApproval(request, 'switchModeRequestResponse', '切换工作模式',
        { targetModeId: args.targetModeId }, args.explanation)
      break
    case 'generateImageRequestQuery':
      if (args?.description) {
        const { description, filePath, referenceImagePaths, aspectRatio } = args
        return queryApproval(request, 'generateImageRequestResponse', 'GenerateImage',
          { description, filePath, referenceImagePaths, aspectRatio })
      }
      break
    case 'askQuestionInteractionQuery':
      if (args?.questions?.length) return questions(args)
      break
    case 'mcpAuthRequestQuery':
      if (args?.serverIdentifier) return mcpAuth(live, args.serverIdentifier)
      break
    case 'createPlanRequestQuery':
      if (args?.plan) return plan(args.plan)
      break
    case 'connectScmRequestQuery': return nativeOnly('连接代码托管服务', 'connectScmRequestResponse')
    case 'prManagementRequestQuery': return nativeOnly('管理拉取请求', 'prManagementResult')
    case 'setupVmEnvironmentArgs': return nativeOnly('设置虚拟机环境')
    case 'replaceEnvArgs': return nativeOnly('替换环境')
  }
}

// 连接仓库、管理 PR 和环境操作需要真实结果。原生未定义拒绝的请求不能伪造成功。
function nativeOnly(type, decline) {
  const message = (type ? type + ' · ' : '') + '此交互请在 Grok 原生客户端处理。'
  return { view: { form: { serverName: 'Grok', readOnly: true, message, canDecline: Boolean(decline) } },
    answer(_, submitted) {
      if (decline && submitted?.action === 'decline') return { [decline]: { rejected: {} } }
      throw new AcpHostError(message, 409)
    } }
}

function interaction(live, item) {
  if (item.execApproval) return execution(item.execApproval) ?? nativeOnly(item.execApproval.operation?.type)
  if (item.mcpElicitation) return elicitation(item.mcpElicitation)
  const query = item.interactionQuery
  if (!query) return nativeOnly()
  const type = Object.keys(query).find(key => key !== 'id')
  return queryCard(live, type, query[type]) ?? nativeOnly(type)
}

function pending(live, item) {
  const { interactionId, turnId, interactionQuery } = item
  const card = interaction(live, item)
  let sending = false
  const canStop = () => Boolean(card.view.form?.readOnly && turnId && live.turnId === turnId)
  const entry = { item, close: card.close, get view() {
    const view = { ...card.view, requestId: interactionId }
    if (canStop()) view.form = { ...view.form, canStop: true }
    return view
  }, async answer(id, submitted) {
    if (sending) throw new AcpHostError('此 Grok 请求已提交。', 409)
    sending = true
    try {
      if (submitted?.action === 'stop') {
        if (!canStop()) throw new AcpHostError('无法停止此请求所属的轮次。', 409)
        return await live.cancel()
      }
      const answer = await card.answer(id, submitted)
      // OAuth 等待期间原请求可能已由终端处理，不能为替换后的交互提交旧答案。
      if (live.signal.aborted || !live.interactions.includes(entry)) throw new AcpHostError('Grok 请求已结束。', 409)
      if (answer.authorizationUrl) {
        sending = false
        return answer
      }
      const response = interactionQuery ? { interactionResponse: { id: interactionQuery.id, ...answer } } : answer
      const result = await live.peer.call('RespondToInteraction', { sessionId: live.sessionId, interactionId, ...response })
      if (result.status !== 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED') {
        throw new AcpHostError('Grok 审批已结束或由其他客户端处理。', 409)
      }
      card.close?.()
    } catch (error) {
      sending = false
      throw error
    }
  } }
  return entry
}

/** 广播每次给出完整清单。重复的原请求沿用提交状态，直至另一端撤回或处理完毕。 */
export function pendingInteractions(live, items) {
  const previous = new Map(live.interactions.map(entry => [entry.item.interactionId, entry]))
  const next = items.map(item => {
    const entry = previous.get(item.interactionId)
    if (!entry || !isDeepStrictEqual(entry.item, item)) return pending(live, item)
    previous.delete(item.interactionId)
    return entry
  })
  for (const entry of previous.values()) entry.close?.()
  return next
}
