import { AcpHostError } from './transport.mjs'

// 审批策略和 Grok 的 Agent / Plan / Ask 是两个独立选择。此项只在 Host 与网页间使用。
export const grokApproval = {
  id: 'grok-approval', name: 'Permissions', category: 'permission', type: 'select', permissionAgent: 'grok',
  options: [
    { value: 'ask', name: 'Ask' },
    { value: 'auto', name: 'Auto' },
    { value: 'always-approve', name: 'Always approve' },
  ],
}

/** 新建和切换使用同一组互斥开关。切回询问必须显式清除两个开关。 */
export function grokApprovalFlags(value) {
  if (!grokApproval.options.some(item => item.value === value)) throw new AcpHostError('未知的 Grok 审批策略。', 400)
  return { yoloMode: value === 'always-approve', autoMode: value === 'auto' }
}

/** 按会话限定通知。附加一个不对应真实客户端的标识，避免只认识客户端的实现广播。 */
export async function requestGrokApproval(transport, sessionId, value) {
  if (!(await transport.ready).grokSessionApproval) throw new AcpHostError('当前 Grok 无法单独切换会话权限。', 409)
  const { yoloMode, autoMode } = grokApprovalFlags(value)
  await transport.agent.notify('_x.ai/yolo_mode_changed', {
    sessionId, clientIdentifier: 'dsh-session-' + sessionId,
    yolo_mode: yoloMode, auto_mode: autoMode, permission_mode: value,
  })
}
