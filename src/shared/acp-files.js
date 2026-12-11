// 文件和终端与 DSH、Codex 共用入口。Host 只能用完整身份查已知目录，不能从网页接收 ACP 目录。
export const acpScopePrefix = 'acp:'

/** 来源 ID 不含冒号，Agent 的原生会话 ID 则允许包含任意分隔符。 */
export function acpScopeIdentity(id) {
  if (!id?.startsWith(acpScopePrefix)) return
  const separator = id.indexOf(':', acpScopePrefix.length)
  if (separator > acpScopePrefix.length && separator + 1 < id.length) {
    return { agentId: id.slice(acpScopePrefix.length, separator), sessionId: id.slice(separator + 1) }
  }
}

/** 会话正文只供本次投递使用，不作为可复用的附件。 */
export function isAcpSessionContext(part) {
  return part?.type === 'resource' && part.resource?.uri?.startsWith('dsh-session:')
}

/** 仅还原 DSH 受管文件的内置下载地址。Agent 的其他资源引用不提供任意 URL 下载。 */
export function acpFileBlock(part) {
  if (part?.type !== 'resource_link' && part?.type !== 'resource') return
  const { uri } = part.resource ?? part
  if (isAcpSessionContext(part)) return
  const stored = part._meta?.['dsh/file']
  if (stored?.file && stored.sessionId && stored.agentId) {
    const { agentId, sessionId, file: { attachmentId, name, bytes } } = stored
    const query = new URLSearchParams({ agentId, sessionId, attachmentId, name })
    return { type: 'file', attachment: { attachmentId, name, bytes, downloadUrl: 'api/acp/file-download?' + query } }
  }
  if (uri) return { type: 'text', text: part.name ? '@' + part.name : uri }
}
