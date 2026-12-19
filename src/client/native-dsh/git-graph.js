import { gitGraphDescriptors, gitGraphNamespace, gitGraphPackage } from '../../shared/git-graph.js'
import { nativeSessionCwd } from './catalog.js'
import { workspaceFileScopeId } from './dual-workspace-files.js'
import { replaceMethod } from './replace-method.js'

/** 右侧栏可同时打开多个会话。按每次调用携带的身份分流，不读当前选中的会话。 */
export function installGitGraphClient(ctx, aggregate) {
  return ctx.inject(['remote', 'remote.gitGraph', 'typert', 'sessions'], scope => {
    const graph = scope.remote.gitGraph
    const descriptors = gitGraphDescriptors(scope.typert.remotes.list())
    if (!descriptors.length) return
    const mounted = scope.remote.$mount({ package: gitGraphPackage, descriptors })
    scope.effect(() => {
      const restore = descriptors.map(({ method }) => {
        const invoke = graph[method]
        return replaceMethod(graph, method, (sessionId, ...args) => {
          const id = workspaceFileScopeId(sessionId, aggregate, () => {
            const draft = scope.sessions.binding(sessionId)?.session?.worktreeDraft?.getSnapshot()
            // 待创建的工作树没有可操作的目录，不能把写入落到原项目。
            return draft ? draft.path : nativeSessionCwd(scope.sessions.list.getSnapshot().byId[sessionId])
          })
          if (id === undefined) return invoke.call(graph, sessionId, ...args)
          return mounted.then(() => scope.get('remote.' + gitGraphNamespace)[method](id, ...args))
        })
      })
      return () => restore.forEach(dispose => dispose())
    })
    return mounted
  })
}
