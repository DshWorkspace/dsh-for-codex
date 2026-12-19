import { Button, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, useSyncExternalStore } from 'react'
import { optionChoices } from '../../shared/acp-presets.js'
import { canLoadOptions } from '../../shared/acp-history.js'
import { adaptSlot } from '../native-dsh/slot-adapter.js'

export const permissionLabels = {
  zh: {
    permissionName: '权限', permissionUnknown: '权限未确认', requested: '已请求：{name}',
    manual: '手动审批', ask: '按规则询问', edits: '接受编辑', plan: '计划', auto: '自动审查', bypass: '跳过审批', always: '始终批准',
    autoHelp: 'Agent 会自动审查工具操作，部分操作可能无需你确认就执行。',
    bypassHelp: 'Agent 可以不经逐次确认就修改文件或执行命令。系统沙箱和其他强制限制仍然有效。',
    sessionRisk: '{help}此选择仅发送到当前会话。', defaultRisk: '{help}此浏览器以后新建的该来源会话都将使用此选择。',
    permissionClose: '关闭', permissionUnavailable: '所选权限当前不可用',
    loadPermissions: '加载权限', loadingPermissions: '正在加载权限…', noPermissions: '此会话未提供权限选项。',
    permissionConfirm: '启用「{name}」？', permissionAcknowledge: '我了解并接受风险', permissionEnable: '启用',
    defaultOnly: '当前 Grok 版本只能在新建会话时指定审批策略。',
  },
  en: {
    permissionName: 'Permissions', permissionUnknown: 'Permissions unconfirmed', requested: 'Requested: {name}',
    manual: 'Manual', ask: 'Ask per rules', edits: 'Accept edits', plan: 'Plan', auto: 'Auto review', bypass: 'Bypass approvals', always: 'Always approve',
    autoHelp: 'The agent reviews tool actions automatically and may proceed without asking you.',
    bypassHelp: 'The agent can edit files and run commands without asking for each action. OS sandboxing and enforced restrictions still apply.',
    sessionRisk: '{help} This choice is sent only to this session.', defaultRisk: '{help} This choice applies to future sessions created for this agent in this browser.',
    permissionClose: 'Close', permissionUnavailable: 'Selected permissions unavailable',
    loadPermissions: 'Load permissions', loadingPermissions: 'Loading permissions…', noPermissions: 'No permissions available for this session.',
    permissionConfirm: 'Enable {name}?', permissionAcknowledge: 'I understand and accept the risks', permissionEnable: 'Enable',
    defaultOnly: 'This Grok version only supports setting approvals when creating a session.',
  },
}

// DSH 的确认框由预设 ID 触发，写回时仍需使用各 Agent 的原生值。
export function permissionChoices(option, t) {
  const names = new Map([
    ['default', option.permissionAgent === 'claude' ? 'manual' : 'ask'],
    ['ask', 'ask'], ['acceptEdits', 'edits'], ['accept-edits', 'edits'], ['plan', 'plan'],
    ['auto', 'auto'], ['bypassPermissions', 'bypass'], ['always-approve', 'always'], ['danger-full-access', 'bypass'],
  ])
  return optionChoices(option).map(({ value, name, description }) => {
    const key = names.get(value)
    const risk = key === 'always' || key === 'bypass' ? 'bypass' : key === 'auto' ? 'auto' : undefined
    return { id: value, value: risk === 'bypass' ? 'danger-full-access' : risk ?? 'acp:' + value,
      name: key && option.permissionAgent !== 'acp' ? t(key) : name, description: risk ? t(risk + 'Help') : description, risk }
  })
}

function AcpPermissionSelect({ session, Native, translate, ...props }) {
  const store = session.acpConfigOptions
  const options = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const lazy = props.useSession(state => canLoadOptions(state) && (state.acpCapabilities.claude || state.acpCapabilities.antigravity))
  const option = options.find(item => item.permissionAgent)
  const t = translate
  const toast = error && <Toast text={error} onDone={() => setError('')} />
  // 只读阶段尚无选项，不能预填权限。与模型入口共用加载、占用检查和观察流版本。
  async function load() {
    setLoading(true)
    setError('')
    try {
      await session.loadConfigOptions()
      if (!store.getSnapshot().some(item => item.permissionAgent)) setError(t('noPermissions'))
    } catch (failure) {
      if (failure.name !== 'AbortError') setError(failure.message)
    } finally {
      setLoading(false)
    }
  }
  if (!option) {
    if (!lazy && !loading) return toast || null
    return <>
      <Button size="sm" variant="ghost" disabled={props.locked || loading} onClick={load}>
        {t(loading ? 'loadingPermissions' : 'loadPermissions')}
      </Button>
      {toast}
    </>
  }
  const choices = permissionChoices(option, t)
  const selected = choices.find(item => item.id === option.currentValue)
  // 通知没有回执。保留可重试的菜单，不给尚未确认的 Grok 策略打勾。
  const currentValue = !selected ? t('permissionUnknown') : option.permissionAgent === 'grok' && !option.confirmed
    ? t('requested', { name: selected.name }) : selected.value
  async function select(value) {
    const choice = choices.find(item => item.value === value)
    if (!choice || option.defaultOnly) return false
    const result = await session.setConfigOption(option.id, choice.id)
    setError(result.ok ? '' : result.error.message)
    return result.ok
  }
  function label(key, ...args) {
    if (key === 'auto.badge') return undefined
    const choice = choices.find(item => item.risk === (key.startsWith('auto.') ? 'auto' : 'bypass'))
    if (!choice) return props.t(key, ...args)
    if (key === 'preset.fullAccess' || key === 'auto.label') return choice.name
    if (key === 'auto.description') return choice.description
    if (key.endsWith('confirm.title')) return t('permissionConfirm', { name: choice.name })
    if (key.endsWith('confirm.description')) return t('sessionRisk', { help: choice.description })
    if (key.endsWith('confirm.acknowledge')) return t('permissionAcknowledge')
    if (key.endsWith('confirm.enable')) return t('permissionEnable')
    return props.t(key, ...args)
  }
  return <span title={option.defaultOnly ? t('defaultOnly') : undefined}>
    <Native {...props} t={label} locked={props.locked || option.defaultOnly} select={select}
      useProjection={() => ({ currentValue })} usePermissionCatalog={read => read({ value: { options: choices } })} />
    {toast}
  </span>
}

/** 仅接管 ACP 会话的原生权限插槽。选项目录跟随当前绑定，不污染全局预设。 */
export function installAcpPermissionPicker(scope, ownsSession) {
  const translate = scope.locale.bind('acp.settings')
  adaptSlot(scope, 'conversation.input.permission', entry => entry.locale === 'permission.access', (inject, Native) => ({
    inject: (id, ...args) => ownsSession(id)
      ? { acpId: id, acpSession: scope.sessions.binding(id)?.session }
      : inject(id, ...args),
    component: ({ acpId, acpSession, ...props }) => acpId === undefined ? <Native {...props} />
      : acpSession ? <AcpPermissionSelect key={acpId} session={acpSession} {...{ Native, translate }} {...props} /> : null,
  }))
}
