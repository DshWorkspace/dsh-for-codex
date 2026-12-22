import { acpScopeIdentity } from '../shared/acp-files.js'

async function fetchResult(url, options) {
  const response = await fetch(url, options)
  if (response.status === 401) throw new Error('网页访问已过期，请从 DSH 的启动链接重新打开。')
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error), {
    status: response.status, readState: result.readState, reason: result.reason, activity: result.activity,
    worktreeRecovery: result.worktreeRecovery, newSessionRecovery: result.newSessionRecovery,
  })
  return result
}

export function readPage(collection, parameters, signal) {
  const url = new URL(`api/codex/${collection}`, document.baseURI)
  url.search = new URLSearchParams(parameters).toString()
  return fetchResult(url, { signal })
}

/** 由 Host 返回真实目录路径，供工作区聚合及目录定位核对别名。 */
export async function readWorkspacePathIdentities(paths, signal) {
  const url = new URL('api/aggregate/workspace-paths', document.baseURI)
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paths }), cache: 'no-store', signal })
  if (!response.ok) throw new Error('无法核对工作目录。')
  const { paths: identities } = await response.json()
  if (!identities || typeof identities !== 'object') throw new Error('工作目录身份响应无效。')
  return identities
}

/** 单条会话的归属可晚于发送确认，切换网页入口时仍提交这次登记。 */
export function attachDshWorkspace(sessionId) {
  return fetchResult(new URL('api/aggregate/workspace-membership', document.baseURI), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }), keepalive: true,
  })
}

export function requestSessionMarkdown(threadId, signal) {
  const acp = acpScopeIdentity(threadId)
  const url = new URL(acp ? 'api/acp/session-export' : 'api/codex/session-export', document.baseURI)
  url.search = new URLSearchParams(acp ?? { threadId })
  return fetch(url, { signal })
}

export async function readSessionMarkdown(threadId, signal) {
  const response = await requestSessionMarkdown(threadId, signal)
  if (response.status === 401) throw new Error('网页访问已过期，请从 DSH 的启动链接重新打开。')
  const markdown = await response.text()
  if (!response.ok) throw new Error(markdown || '无法导出会话。')
  return markdown
}

/** 通过 DSH 同源入口提交明确的会话管理动作。 */
export function writeThreadAction(parameters, signal) {
  return writeAction('thread-action', parameters, signal)
}

/** 查询范围可能包含完整目录，通过同源请求体发送，不把用户搜索内容和 ID 写入 URL。 */
export function readInputMatches(parameters, signal) {
  return writeAction('search-inputs', parameters, signal)
}

export function writeCommandAction(parameters, signal) {
  return writeAction('command-action', parameters, signal)
}

export function writeWorktreeAction(parameters, signal) {
  return writeAction('worktree-action', parameters, signal)
}

export function writeProjectAction(parameters, signal) {
  return writeAction('project-action', parameters, signal)
}

/** 发送、继续、停止和队列操作沿用项目已有的同源传输。 */
export function writeConversationAction(parameters, signal) {
  if (parameters.action === 'prompt') {
    return writeWithConfirmation('conversation-action', parameters, signal,
      '等待发送确认超时。请查看会话和待发队列确认消息是否送达。')
  }
  if (parameters.action === 'queue' && ['steer', 'restore-steer'].includes(parameters.operation)) {
    return writeWithConfirmation('conversation-action', parameters, signal,
      '等待待发消息确认超时。请查看队列中的投递状态。')
  }
  return writeAction('conversation-action', parameters, signal)
}

/** 使用正在等待的原生请求标识提交答案。 */
export function writeQuestionAnswer(parameters, signal) {
  return writeAnswer('question-answer', parameters, signal)
}

export function writeApprovalDecision(parameters, signal) {
  return writeAction('approval-decision', parameters, signal)
}

export function writeMcpElicitation(parameters, signal) {
  return writeAction('mcp-elicitation', parameters, signal)
}

export function writeCodexCapability(collection, parameters, signal) {
  return writeAction(collection, parameters, signal)
}

/** 仅用于活跃 Codex 主会话一轮正常结束后的实时输入预测，支持随时中止。 */
export function requestComposerPrediction(parameters, signal) {
  return writeAction('predictions', parameters, signal)
}

/** 读取 Host 端持久化的单条 Codex 会话预测文本。 */
export function readComposerPrediction(threadId, signal) {
  return readPage('predictions-cache', { threadId }, signal)
}

/** 清除 Host 端持久化的单条 Codex 会话预测文本（传 turnId 时避免误删更新轮次）。 */
export function clearComposerPrediction(threadId, turnId, signal) {
  return writeAction('predictions-cache', { threadId, ...(turnId && { turnId }) }, signal)
}

export function writePermissionAction(parameters, signal) {
  return writeAction('permission-action', parameters, signal)
}

export const modelDefaultChanged = 'dsh-codex-model-default-changed'

export function writeModelDefault(selection, signal) {
  return writeAction('model-default', { selection }, signal)
}

/** 异步答复优先通过 Codex 原生输入送进提问所在的轮次。 */
export function writeAsyncQuestionAnswer(parameters, signal) {
  return writeAnswer('async-question-answer', parameters, signal)
}

function writeAnswer(route, parameters, signal) {
  return writeWithConfirmation(route, parameters, signal, '等待答复确认超时。请查看会话和待发队列确认答案是否送达。')
}

async function writeWithConfirmation(route, parameters, signal, timeoutMessage) {
  const deadline = AbortSignal.timeout(25_000)
  try {
    return await writeAction(route, parameters, signal ? AbortSignal.any([signal, deadline]) : deadline)
  } catch (error) {
    if (error === deadline.reason) {
      throw new Error(timeoutMessage, { cause: error })
    }
    throw error
  }
}

function writeAction(route, parameters, signal) {
  const url = new URL(`api/codex/${route}`, document.baseURI)
  return fetchResult(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters), signal,
  })
}

export function directoryTitle(directory) {
  return directory.split(/[/\\]/).filter(Boolean).at(-1) || directory
}
