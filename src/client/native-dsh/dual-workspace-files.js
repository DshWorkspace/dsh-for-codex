import { acpWorkspaceScope } from '../native-acp/workspace-id.js'
import { codexFileScopePrefix } from '../../shared/dual-web-entry.js'
import { isLocalSessionId } from '../../shared/local-session.js'
import { codexNativeSessionId } from './codex-session-id.js'
import { replaceMethod } from './replace-method.js'
import { nativeSessionCwd } from './catalog.js'

/** 文件和 Git Graph 共用来源标记。只在 Codex 草稿没有原生线程时读取网页选中的目录。 */
export function workspaceFileScopeId(sessionId, aggregate, draftCwd, prefix = codexFileScopePrefix) {
  const acpId = aggregate && acpWorkspaceScope(sessionId)
  if (acpId) return acpId
  const sourceId = aggregate ? codexNativeSessionId(sessionId) : sessionId
  if (sourceId === undefined) return
  const cwd = isLocalSessionId(sourceId) && draftCwd()
  return prefix + (cwd ? `${sourceId}:${cwd}` : sourceId)
}

/** 复用原生文件服务。双入口标记 Codex 来源，网页草稿另外携带已选目录。 */
export function installCodexFileScope(ctx, sharedWeb = true, aggregate = false) {
  const prefix = sharedWeb ? codexFileScopePrefix : ''
  ctx.inject(['remote', 'remote.workspaceFiles', 'sessions', 'typert'], scope => scope.effect(() => {
    const files = scope.remote.workspaceFiles
    const release = []
    for (const name of ['read', 'readBytes', 'stat', 'list', 'search', 'changes']) {
      const invoke = files[name]
      if (typeof invoke !== 'function') continue
      const location = scope.typert?.remotes.get('workspaceFiles/' + name)?.parameters[1]?.wire === 'location'
      release.push(replaceMethod(files, name, (sessionId, ...args) => {
        const id = workspaceFileScopeId(sessionId, aggregate,
          () => nativeSessionCwd(scope.sessions.list.getSnapshot().byId[sessionId]), prefix)
        // 原生请求（包括远端 hostId）原样交给 DSH。只提升外部会话仍在传入的路径字符串。
        if (id !== undefined && location && typeof args[0] === 'string') args[0] = { path: args[0] }
        return invoke.call(files, id ?? sessionId, ...args)
      }))
    }
    return () => release.forEach(dispose => dispose())
  }))
}
