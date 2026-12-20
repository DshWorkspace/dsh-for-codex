import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { AcpHostError } from '../errors.mjs'
import { acpInteraction } from '../interactions.mjs'
import { grokApprovalFlags } from '../grok-approval.mjs'

export async function readPolicy(home) {
  const raw = await readFile(join(home, 'config.toml'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const { sandbox = {}, permission = {}, ui = {} } = parse(raw ?? '')
  const profile = sandbox.profile ?? 'workspace'
  if (!['workspace', 'enabled', 'disabled', 'readonly', 'read-only'].includes(profile)) {
    throw new AcpHostError('此 Grok 沙箱配置使用独立运行目录，请先核对配置或切回 ACP。', 409)
  }
  const readOnly = ['readonly', 'read-only'].includes(profile)
  return { readOnly, deny: permission.deny ?? [], allow: permission.allow ?? [],
    initial: ui.permission_mode === 'auto' ? 'auto' : 'ask' }
}

/** 外部终端保留自己的客户端权限和沙箱。只有 DSH 管理的会话才需要初始化执行策略。 */
export async function setApproval(peer, sessionId, clientInstanceId, policy, value, resuming = false) {
  const { yoloMode, autoMode } = grokApprovalFlags(value)
  let confirmed = false
  if (clientInstanceId) {
    const result = await peer.call('PushAgentHostSessionPermissions', { sessionId, clientInstanceId, permissions: {
      approvalMode: yoloMode ? 1 : autoMode ? 2 : 3, readBoundary: 2, promptWorkspaceWrites: !yoloMode,
      userConfiguredPolicy: { type: policy.readOnly ? 'TYPE_WORKSPACE_READONLY' : 'TYPE_WORKSPACE_READWRITE', networkAccess: false },
      deny: policy.deny, allow: policy.allow, autoMode,
    } })
    // 已落盘的空闲会话先保存新客户端的策略。accepted 只表示当前激活的客户端，
    // Grok 到第一条 SendAction 才切换权限归属，未提供策略的槽位默认只读。
    confirmed = result.accepted === true
    if (!confirmed && !resuming) throw new AcpHostError('Grok 未确认会话权限，已停止投递。', 409)
  }
  await peer.call('Grok.SetSessionPermissionMode', { sessionId, configuredMode: yoloMode ? 3 : autoMode ? 2 : 1,
    hookPermissionMode: yoloMode ? 4 : autoMode ? 3 : 1, canPresentPermissionPrompt: true, autoReview: autoMode,
    ...(clientInstanceId && { clientFrontEnd: 3 }) })
  return { value, confirmed }
}

function approval(toolCall, description) {
  return acpInteraction('session/request_permission', { toolCall, description,
    options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] })
}

function execApproval(request) {
  const { operation, toolCallId, hookToolName } = request
  const value = operation.shell ?? operation.write ?? operation.read ?? operation.delete ?? operation.mcp ?? operation.tool ?? {}
  const toolCall = { toolCallId, title: hookToolName ?? value.command ?? value.path ?? operation.type,
    rawInput: { command: value.command, path: value.path, cwd: value.workingDirectory },
    ...(operation.write && { content: [{ type: 'diff', path: value.path, oldText: value.before, newText: value.after }] }) }
  return approval(toolCall, value.reason)
}

/** WebSearch 和 WebFetch 是原生交互查询，必须保留查询 ID，不能用 execApproval 应答。
 * 只有搜索的 rejected 支持区分主动拒绝 (REJECTED) 与取消 (DISMISSED)。 */
function webApproval(query) {
  const search = query.webSearchRequestQuery
  const { args, hookApprovalRequirement } = search ?? query.webFetchRequestQuery
  const title = search ? search.xSearch ? 'XSearch' : 'WebSearch' : 'WebFetch'
  const rawInput = search ? { query: args.searchTerm } : { url: args.url }
  const card = approval({ toolCallId: args.toolCallId, title: 'Grok · ' + title, rawInput }, hookApprovalRequirement?.reason)
  const response = search ? 'webSearchRequestResponse' : 'webFetchRequestResponse'
  return { view: card.view, answer(id) {
    const { optionId } = card.answer(id).outcome
    const verdict = optionId === 'allow' ? { approved: {} }
      : { rejected: search ? { decline: optionId === 'deny' ? 1 : 2 } : {} }
    return { interactionResponse: { id: query.id, [response]: verdict } }
  } }
}

function interaction(item) {
  if (item.execApproval) {
    const card = execApproval(item.execApproval)
    return { view: card.view, answer: id => ({ execApproval: { approved: card.answer(id).outcome.optionId === 'allow' } }) }
  }
  const query = item.interactionQuery
  if (query?.webSearchRequestQuery?.args?.searchTerm || query?.webFetchRequestQuery?.args?.url) return webApproval(query)
  if (query?.askQuestionInteractionQuery) {
    const { questions } = query.askQuestionInteractionQuery.args
    const card = acpInteraction('_x.ai/ask_user_question', { questions: questions.map(q =>
      ({ question: q.prompt, options: q.options, multiSelect: q.allowMultiple })) })
    return { view: card.view, answer(id, submitted) {
      const result = card.answer(id, submitted)
      const answers = questions.map(q => ({ questionId: q.id, freeformText: result.annotations?.[q.prompt]?.notes,
        selectedOptionIds: q.options?.filter(o => result.answers?.[q.prompt]?.includes(o.label)).map(o => o.id) }))
      return { interactionResponse: { id: query.id, askQuestionInteractionResponse: {
        result: result.answers ? { success: { answers } } : { rejected: {} },
      } } }
    } }
  }
  if (item.mcpElicitation) {
    const { serverName, elicitation, url } = item.mcpElicitation
    const card = acpInteraction('elicitation/create', { serverName, message: elicitation?.message,
      ...(url ? { mode: 'url', ...url } : { mode: 'form', requestedSchema: JSON.parse(elicitation.requestedSchemaJson) }) })
    return { view: card.view, answer(id, submitted) {
      const { action, content } = card.answer(id, submitted)
      return { mcpElicitation: { action: { accept: 1, decline: 2, cancel: 3 }[action], content } }
    } }
  }
  if (query?.createPlanRequestQuery) {
    const { args } = query.createPlanRequestQuery
    const card = acpInteraction('_x.ai/exit_plan_mode', { planContent: args.plan })
    return { view: card.view, answer(id, submitted) {
      const response = card.answer(id, submitted)
      const result = response.outcome === 'approved' ? { success: {} } : { error: { error: response.feedback || 'Plan declined' } }
      return { interactionResponse: { id: query.id, createPlanRequestResponse: { result } } }
    } }
  }
  if (query?.switchModeRequestQuery) {
    const { args } = query.switchModeRequestQuery
    const card = approval({ toolCallId: item.interactionId, title: '切换工作模式 ' + args.targetModeId }, args.explanation)
    return { view: card.view, answer: id => ({ interactionResponse: { id: query.id,
      switchModeRequestResponse: card.answer(id).outcome.optionId === 'allow' ? { approved: {} } : { rejected: {} } } }) }
  }
  const message = '此交互请在 Grok 原生客户端处理。'
  return { view: { form: { serverName: 'Grok', readOnly: true, message } },
    answer() { throw new AcpHostError(message, 409) } }
}

/** 每次广播都是完整清单。以原生 ID 核对竞答，不用网页请求序号猜测目标。 */
export function pendingInteractions(peer, sessionId, items) {
  return items.map(item => {
    const { interactionId } = item
    const card = interaction(item)
    return { view: { ...card.view, requestId: interactionId }, async answer(id, submitted) {
      const result = await peer.call('RespondToInteraction', { sessionId, interactionId, ...card.answer(id, submitted) })
      if (result.status !== 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED') {
        throw new AcpHostError('Grok 审批已结束或由其他客户端处理。', 409)
      }
    } }
  })
}
