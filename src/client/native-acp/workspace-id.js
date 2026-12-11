import { acpScopeIdentity, acpScopePrefix } from '../../shared/acp-files.js'

/** 独立和聚合页都由同一份启动目录判定来源，不能将原生 DSH 或 Codex ID 当成 ACP。 */
export function acpWorkspaceIdentity(displayId) {
  if (typeof displayId !== 'string') return
  const identity = acpScopeIdentity(acpScopePrefix + displayId)
  if (!identity) return
  const mode = globalThis.__DSH_CODEX_WEB_MODE__
  const owns = ({ id }) => id === identity.agentId
  if (mode?.acpAgents?.some(owns) || mode?.drainingAcpAgents?.some(owns)) return identity
}

export function acpWorkspaceScope(displayId) {
  if (acpWorkspaceIdentity(displayId)) return acpScopePrefix + displayId
}
