import { acpScopeIdentity, acpScopePrefix } from '../../shared/acp-files.js'
import { acpModeAgentId } from '../../shared/web-mode.js'
import { codexFileScopePrefix } from '../../shared/dual-web-entry.js'
import { acpWorkspaceScope } from '../native-acp/workspace-id.js'

const taskPrefix = 'external:'
const invalid = { ok: false, error: { code: 'schedule/input-invalid', details: { code: 'invalid_rule' } } }

/** 任务 ID 与目标会话分别路由。重名任务、已停用的来源都不能改变原任务所在的存储域。 */
export function scheduleRequests(request, native) {
  const mode = globalThis.__DSH_CODEX_WEB_MODE__?.mode
  const aggregate = mode === 'aggregate'
  const choice = acpModeAgentId(mode)
  function targetId(id) {
    if (typeof id !== 'string') return
    const acp = acpWorkspaceScope(id)
    if (acp) return acp
    if (native) return id.startsWith(codexFileScopePrefix) ? id.slice(codexFileScopePrefix.length) : undefined
    if (!choice) return id
  }
  function display(id) {
    return id.startsWith(acpScopePrefix) ? id.slice(acpScopePrefix.length) : native ? codexFileScopePrefix + id : id
  }
  function visible(task) {
    const acp = acpScopeIdentity(task.target.sessionId)
    return aggregate || (choice ? acp?.agentId === choice : !acp)
  }
  const receipt = value => ({ ...value, targetSessionId: display(value.targetSessionId) })
  function project(task) {
    return {
      ...task, id: native ? taskPrefix + task.id : task.id,
      ...(task.target && { target: { ...task.target, sessionId: display(task.target.sessionId) } }),
      ...(task.involvedSessionIds && { involvedSessionIds: task.involvedSessionIds.map(display) }),
      ...(task.lastDelivery && { lastDelivery: receipt(task.lastDelivery) }),
      ...(task.records && { records: task.records.map(receipt) }),
    }
  }
  return async function route(method, params, ...args) {
    if (method === 'catalog') {
      const [local, remote] = await Promise.all([request(method), native?.catalog()])
      if (!local.ok) return local
      if (remote && !remote.ok) return remote
      return { ok: true, value: [...(remote?.value ?? []), ...local.value.filter(visible).map(project)] }
    }
    if (method === 'deleteInactive') {
      // 独立页面只能清理当前来源展示的记录，按读取时的版本删除，避免覆盖并发改动。
      if (!aggregate) {
        const catalog = await route('catalog')
        if (!catalog.ok) return catalog
        let deleted = 0
        for (const item of catalog.value) {
          if (item.status !== 'ended') continue
          const result = await request('edit', { id: item.id, action: 'delete', expectedUpdatedAt: item.updatedAt })
          if (!result.ok) return result
          if (result.value.deleted) deleted++
        }
        return { ok: true, value: { deleted } }
      }
      const local = await request(method)
      if (!local.ok || !native) return local
      const remote = await native.deleteInactive()
      return remote.ok ? { ok: true, value: { deleted: local.value.deleted + remote.value.deleted } } : remote
    }
    const target = params?.target ?? params?.patch?.target
    const sessionId = target?.kind === 'session' ? targetId(target.sessionId) : undefined
    const external = method === 'create' ? sessionId !== undefined : params?.id?.startsWith(taskPrefix)
    if (native && !external) {
      if (sessionId !== undefined) return invalid
      return native[method](params, ...args)
    }
    if (target && !sessionId) return invalid
    if (native && params.id) params = { ...params, id: params.id.slice(taskPrefix.length) }
    if (sessionId) {
      const mapped = { ...target, sessionId }
      params = method === 'create' ? { ...params, target: mapped } : { ...params, patch: { ...params.patch, target: mapped } }
    }
    const result = await request(method, params)
    return result.ok && result.value?.id ? { ok: true, value: project(result.value) } : result
  }
}
