import { acpWorkspaceScope } from '../native-acp/workspace-id.js'
import { codexFileScopePrefix } from '../../shared/dual-web-entry.js'
import { isLocalSessionId } from '../../shared/local-session.js'
import { codexNativeSessionId } from './codex-session-id.js'
import { replaceMethod } from './replace-method.js'
import { nativeSessionCwd } from './catalog.js'

/** 复用原生文件服务。双入口标记 Codex 来源，网页草稿另外携带已选目录。 */
export function installCodexFileScope(ctx, sharedWeb = true, aggregate = false) {
  const prefix = sharedWeb ? codexFileScopePrefix : ''
  ctx.inject(['remote', 'remote.workspaceFiles', 'sessions'], scope => scope.effect(() => {
    const files = scope.remote.workspaceFiles
    const release = []
    for (const name of ['read', 'readBytes', 'stat', 'list', 'search', 'changes']) {
      const invoke = files[name]
      if (typeof invoke !== 'function') continue
      release.push(replaceMethod(files, name, (sessionId, ...args) => {
        const acpId = aggregate && acpWorkspaceScope(sessionId)
        if (acpId) return invoke.call(files, acpId, ...args)
        const sourceId = aggregate ? codexNativeSessionId(sessionId) : sessionId
        if (sourceId === undefined) return invoke.call(files, sessionId, ...args)
        const cwd = isLocalSessionId(sourceId) ? nativeSessionCwd(scope.sessions.list.getSnapshot().byId[sessionId]) : undefined
        const id = cwd ? `${sourceId}:${cwd}` : sourceId
        return invoke.call(files, prefix + id, ...args)
      }))
    }
    return () => release.forEach(dispose => dispose())
  }))
}
