import { acpWorkspaceIdentity } from '../native-acp/workspace-id.js'
import { codexFileScopePrefix, standaloneExternalWorkspacePrefix } from '../../shared/dual-web-entry.js'

/** 从聚合会话身份取得 Codex 原生 ID，其他来源保留各自的路由。 */
export function codexNativeSessionId(displayId) {
  if (typeof displayId !== 'string') return undefined
  const mode = globalThis.__DSH_CODEX_WEB_MODE__
  if (mode?.standalone) return acpWorkspaceIdentity(displayId) ? undefined : displayId
  return displayId.startsWith(codexFileScopePrefix) ? displayId.slice(codexFileScopePrefix.length) || undefined : undefined
}

/** 为 Codex 原生 ID 加上 Web 聚合路由使用的来源标记。 */
export function codexDisplaySessionId(nativeId) {
  return globalThis.__DSH_CODEX_WEB_MODE__?.standalone ? nativeId : codexFileScopePrefix + nativeId
}

/** 工作区有独立的来源前缀，极简版的 project: 和 directory: 是原生标识。 */
export function codexNativeWorkspaceId(displayId) {
  if (!globalThis.__DSH_CODEX_WEB_MODE__?.standalone) return codexNativeSessionId(displayId)
  return typeof displayId === 'string' && !displayId.startsWith(standaloneExternalWorkspacePrefix) ? displayId : undefined
}
