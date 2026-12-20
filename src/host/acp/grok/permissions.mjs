import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { AcpHostError } from '../errors.mjs'
import { grokApprovalFlags } from '../grok-approval.mjs'

export async function readPolicy(home) {
  const raw = await readFile(join(home, 'config.toml'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const { sandbox = {}, permission = {}, ui = {} } = parse(raw ?? '')
  const profile = sandbox.profile ?? 'workspace'
  if (!['workspace', 'enabled', 'disabled', 'readonly', 'read-only'].includes(profile)) {
    throw new AcpHostError('此 Grok 沙箱配置使用独立运行目录，请先核对配置或切回 ACP。', 409)
  }
  const readOnly = ['readonly', 'read-only'].includes(profile)
  return { readOnly, deny: permission.deny ?? [], allow: permission.allow ?? [],
    initial: ui.permission_mode === 'auto' ? 'auto' : 'ask' }
}

/** 外部终端保留自己的客户端权限和沙箱。只有 DSH 管理的会话才需要初始化执行策略。 */
export async function setApproval(peer, sessionId, clientInstanceId, policy, value, resuming = false) {
  const { yoloMode, autoMode } = grokApprovalFlags(value)
  let confirmed = false
  if (clientInstanceId) {
    const result = await peer.call('PushAgentHostSessionPermissions', { sessionId, clientInstanceId, permissions: {
      approvalMode: yoloMode ? 1 : autoMode ? 2 : 3, readBoundary: 2, promptWorkspaceWrites: !yoloMode,
      userConfiguredPolicy: { type: policy.readOnly ? 'TYPE_WORKSPACE_READONLY' : 'TYPE_WORKSPACE_READWRITE', networkAccess: false },
      deny: policy.deny, allow: policy.allow, autoMode,
    } })
    // 已落盘的空闲会话先保存新客户端的策略。accepted 只表示当前激活的客户端，
    // Grok 到第一条 SendAction 才切换权限归属，未提供策略的槽位默认只读。
    confirmed = result.accepted === true
    if (!confirmed && !resuming) throw new AcpHostError('Grok 未确认会话权限，已停止投递。', 409)
  }
  await peer.call('Grok.SetSessionPermissionMode', { sessionId, configuredMode: yoloMode ? 3 : autoMode ? 2 : 1,
    hookPermissionMode: yoloMode ? 4 : autoMode ? 3 : 1, canPresentPermissionPrompt: true, autoReview: autoMode,
    ...(clientInstanceId && { clientFrontEnd: 3 }) })
  return { value, confirmed }
}
