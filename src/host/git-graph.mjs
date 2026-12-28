import { gitGraphDescriptors, gitGraphNamespace, gitGraphPackage } from '../shared/git-graph.js'
import { acpScopeIdentity } from '../shared/acp-files.js'
import { codexFileScopePrefix } from '../shared/dual-web-entry.js'
import { isWorkspaceDirectory, localWorkspaceRoot } from './workspace-paths.mjs'

/** 复用已安装的 Git 服务，保留同一份仓库监听、写入互斥和操作校验。 */
export async function installGitGraphHost(ctx) {
  const { TypertRemoteService, RemoteError } = await ctx.loader.import('@deepseek-ai/dsh-typert-protocol')
  class CodexGitGraph extends TypertRemoteService {
    constructor() { super(ctx, gitGraphNamespace) }

    async forward(sessionId, request, signal) {
      const { peer, request: { method } } = this.ctx.invocation
      if (peer.principal.kind !== 'owner') {
        throw new RemoteError('remote-access/denied', '只有 Host 所有者可以访问外部会话的 Git 仓库。', {
          action: `${gitGraphNamespace}/${method}`, reason: 'owner-required',
        })
      }
      const external = sessionId.startsWith(codexFileScopePrefix) || acpScopeIdentity(sessionId)
      const files = external && await this.ctx.typert.lookups.get('workspaceFileScope')?.resolve(sessionId)
      const cwd = localWorkspaceRoot(files)
      if (!cwd || !await isWorkspaceDirectory(cwd)) {
        throw new RemoteError('gitGraph/workspace-unavailable', '当前会话的 Git 工作目录不可用。', {})
      }
      signal.throwIfAborted()
      // 仅在调用边界提供 WhitePlusMS 读取的会话头，不改变 DSH 的 Agent 查找。
      return this.ctx.gitGraph[method]({ session: { header: { cwd } } }, request, signal)
    }
  }
  new CodexGitGraph()

  // 插件服务与 Typert 清单由不同的加载器挂载。每份清单整批注册和撤销。
  const local = ctx.typert.local
  let unregister
  function sync() {
    if (unregister) {
      unregister()
      unregister = undefined
    }
    const invocations = gitGraphDescriptors(local.list())
    if (!invocations.length) return
    unregister = ctx.typert.register({
      package: gitGraphPackage, face: 'host', schemas: [], invocations,
      model: { services: [], events: [], objects: [] },
    })
  }
  local.subscribe(({ key }) => {
    if (key === 'gitGraph/repositories') sync()
  })
  sync()
}
