import { randomUUID } from 'node:crypto'
import { startMcpLogin } from './mcp-login.mjs'
import { grokHistory } from './history.mjs'
import { AcpHostError } from '../errors.mjs'

/** 管理操作的服务、工具和子会话必须来自该会话刚取得的清单。 */
export async function manageGrokHost(record, input, signal) {
  const { peer, sessionId, tasks } = record.nativeSession
  const { operation, action, name, tool, enabled } = input
  const unavailable = () => new AcpHostError('Grok 未提供此操作或目标已变化。', 409)
  if (operation === 'compact' && peer.localLoop) {
    await peer.call('Grok.RequestAutoCompaction', { sessionId })
    return { accepted: true }
  }
  if (operation === 'skills') {
    const result = await peer.call('ListSkills', { sessionId, workspacePaths: [record.info.cwd] }, signal)
    return { skills: (result.skills ?? []).filter(row => row.name).map(row =>
      ({ name: row.name, description: row.skill?.description })) }
  }
  if (operation === 'tasks') return { tasks }
  if (['stop', 'inspect', 'message'].includes(operation)) {
    const task = tasks.find(row => row.kind === input.kind && row.id === input.id)
    if (!task) throw unavailable()
    if (operation === 'inspect' && task.canRead) {
      const child = task.childSessionId
      const { checkpoint } = await peer.call('ReadSession', { sessionId: child }, signal)
      if (!checkpoint?.conversationState) throw unavailable()
      const log = await grokHistory(peer, child, checkpoint.conversationState, undefined, signal)
      return { output: log.filter(entry => entry.update?.sessionUpdate === 'agent_message_chunk')
        .map(entry => entry.update.content.text).join('\n') }
    }
    if (operation === 'stop' && task.canStop) {
      await peer.call('AbortBackgroundWork', { sessionId, workId: task.id })
    } else if (operation === 'message' && task.canSend && typeof input.text === 'string' && input.text.trim()) {
      await peer.call('Grok.SendChildMessage', { sessionId, childSessionId: task.childSessionId, text: input.text,
        messageId: randomUUID(), delivery: input.queue ? 2 : 1 })
    } else throw unavailable()
    return { accepted: true }
  }
  if (operation !== 'mcp') throw unavailable()
  if (action === 'login' || action === 'login-status') {
    const live = record.nativeSession
    const attempts = live.mcpLogins ??= new Map()
    if (action === 'login-status') {
      const attempt = Array.from(attempts.values()).find(item => item.attemptId === input.attemptId)
      return { state: attempt?.state ?? 'unknown' }
    }
    if (!name || typeof name !== 'string') throw unavailable()
    const previous = attempts.get(name)
    if (previous?.state === 'pending') return previous.first
    const attempt = startMcpLogin(live, { name })
    attempts.set(name, attempt)
    try {
      return await attempt.first
    } catch (error) {
      if (attempts.get(name) === attempt) attempts.delete(name)
      throw error
    }
  }
  const list = await peer.call('Grok.ListMcpServers', { sessionId, refresh: action === 'reload' }, signal)
  const rows = list.servers ?? []
  const { servers = [] } = await peer.call('ListMcpServers', { workspacePaths: [record.info.cwd] }, signal)
  const config = row => servers.find(item => item.identifier === row.serverIdentifier)
  if (['list', 'reload'].includes(action)) return { servers: rows.map(row => {
    const server = config(row)
    const login = record.nativeSession.mcpLogins?.get(row.name)
    const authorized = row.ready && login?.signedIn && login.server?.serverIdentifier === row.serverIdentifier
    return {
      name: row.name, runtimeStatus: row.ready ? 'connected' : row.starting ? 'starting' : row.needsSignIn ? 'authenticationRequired' : 'failed',
      authStatus: row.needsSignIn ? 'notLoggedIn' : authorized ? 'oAuth' : 'unknown', enabled: server && !server.disabled,
      canLogin: Boolean(row.needsSignIn && row.serverIdentifier && !server?.disabled),
      tools: (row.ready?.tools ?? []).map(({ name, description, enabled }) => ({ name, description, enabled: Boolean(enabled) })),
    }
  }) }
  const row = rows.find(item => item.name === name)
  if (!row) throw unavailable()
  const server = config(row)
  if (!server || action !== 'toggle' || typeof enabled !== 'boolean') throw unavailable()
  if (tool != null && !row.ready?.tools?.some(entry => entry.name === tool)) throw unavailable()
  await peer.call('UpdateMcpServer', { identifier: server.identifier, workspacePath: server.workspacePath,
    action: tool == null ? enabled ? 3 : 4 : enabled ? 10 : 9, toolName: tool })
  return { accepted: true }
}
