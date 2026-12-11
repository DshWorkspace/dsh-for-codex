import { acpWorkspaceIdentity, acpWorkspaceScope } from '../native-acp/workspace-id.js'
import { acpRequest } from '../native-acp/transport.js'
import { readPage } from '../api.js'
import { remoteFailure, sessionReadScope } from './catalog.js'
import { threadReferenceCandidates } from '../../shared/thread-reference-candidates.js'
import { codexNativeSessionId } from './codex-session-id.js'

/** 只匹配同来源的标题，Host 根据只读能力或已有快照确认候选，不在浏览时请求会话正文。 */
async function acpCandidates(sessions, sessionId, source, query, signal) {
  const { ids, byId } = sessions.list.getSnapshot()
  const rows = ids.filter(id => id.startsWith(source.agentId + ':')).map(id => {
    const { displayTitle, blank, cwd, updatedAt, archived } = byId[id]
    return { id, name: displayTitle, ephemeral: blank, cwd, createdAt: updatedAt / 1000, archived }
  })
  const matches = threadReferenceCandidates(rows, sessionId, byId[sessionId]?.cwd, query)
  if (!matches.length) return []
  const accepted = await acpRequest('session-references', {}, signal, {
    ...source, ids: matches.map(item => item.sessionId.slice(source.agentId.length + 1)),
  })
  const references = new Map(accepted.map(item => [item.sessionId, item]))
  return matches.filter(item => references.has(item.sessionId)).map(item => ({ ...item, ...references.get(item.sessionId) }))
}

/** 将 DSH 原生 @ 菜单接到会话所属来源的文件和会话候选。 */
export function installFileReferences(ctx, catalog, aggregate = false) {
  if (!aggregate || !catalog || globalThis.__DSH_CODEX_WEB_MODE__?.standalone) ctx.inject(['inputTriggers'], scope => scope.effect(() => {
    const triggers = scope.inputTriggers
    const serialize = triggers.serializeReference
    async function serializeReference(source, ref, signal) {
      const text = await serialize.call(this, source, ref, signal)
      // DSH 为下钻保留目录的开引号。发送已选引用时要闭合，历史才能按完整路径显示。
      return source === 'reference' && text.startsWith('@"') && text.endsWith('/') ? `${text}"` : text
    }
    triggers.serializeReference = serializeReference
    return () => { if (triggers.serializeReference === serializeReference) triggers.serializeReference = serialize }
  }))
  const fileKey = 'remote.fileReferences'
  const sessionKey = 'remote.sessionReferenceResolver'
  ctx.inject([fileKey, sessionKey, 'sessions'], scope => scope.effect(() => {
    const files = scope.get(fileKey)
    const sessions = scope.get(sessionKey)
    const originalList = Object.getOwnPropertyDescriptor(files, 'list')
    const originalCandidates = Object.getOwnPropertyDescriptor(sessions, 'candidates')
    const listNative = files.list
    const candidatesNative = sessions.candidates
    async function list(sessionId, query, signal) {
      const threadId = aggregate ? codexNativeSessionId(sessionId) : sessionId
      const acp = aggregate && acpWorkspaceScope(sessionId)
      if (aggregate && !acp && threadId === undefined) return listNative.call(files, sessionId, query, signal)
      try {
        if (acp) return { ok: true, value: await acpRequest('file-references', { threadId: acp, query }, signal) }
        const target = sessionReadScope(scope.sessions, sessionId, undefined, threadId)
        const value = target ? await readPage('file-references', { ...target, query }, signal) : []
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: remoteFailure(error.message) }
      }
    }
    async function candidates(sessionId, query, signal) {
      const threadId = aggregate ? codexNativeSessionId(sessionId) : sessionId
      const acp = aggregate && acpWorkspaceIdentity(sessionId)
      if (aggregate && !acp && threadId === undefined) return candidatesNative.call(sessions, sessionId, query, signal)
      try {
        if (!query.trim()) return { ok: true, value: [] }
        if (acp) return { ok: true, value: await acpCandidates(scope.sessions, sessionId, acp, query, signal) }
        const target = sessionReadScope(scope.sessions, sessionId, undefined, threadId)
        if (!target) return { ok: true, value: [] }
        const snapshot = catalog?.getSnapshot()
        const cwd = target.cwd ?? snapshot?.threads.find(thread => thread.id === threadId)?.cwd
        const matches = snapshot ? threadReferenceCandidates(snapshot.threads, threadId, cwd, query, snapshot.workspacePaths) : []
        const value = matches.length ? matches : await readPage('thread-references', { ...target, query }, signal)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: remoteFailure(error.message) }
      }
    }
    Object.defineProperty(files, 'list', { configurable: true, enumerable: true, value: list })
    Object.defineProperty(sessions, 'candidates', { configurable: true, enumerable: true, value: candidates })
    return () => {
      for (const [remote, key, method, previous] of [[files, 'list', list, originalList], [sessions, 'candidates', candidates, originalCandidates]]) {
        if (Object.getOwnPropertyDescriptor(remote, key)?.value !== method) continue
        if (previous) Object.defineProperty(remote, key, previous)
        else Reflect.deleteProperty(remote, key)
      }
    }
  }))
}
