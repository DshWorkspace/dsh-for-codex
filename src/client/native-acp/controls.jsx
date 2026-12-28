import { Button, Menu, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { QueueDock } from '@deepseek-ai/dsh-client-ui-conversation/src/client/queue/QueueDock.tsx'
import { useRef, useState, useSyncExternalStore } from 'react'
import { McpRequestCard, mcpInteractionLabels } from '../native-dsh/mcp-interaction.jsx'
import { FileChangesRow, changeLabels } from '../native-dsh/turn-changes.jsx'
import { acpChanges } from './content.js'
import { installAntigravityToolRows } from './antigravity-tool-rows.jsx'
import { installAntigravityArtifacts } from './antigravity-artifacts.jsx'
import { optionChoices } from '../../shared/acp-presets.js'
import { installAcpPermissionPicker } from './permissions.jsx'
import { installAcpCommands } from './commands.jsx'
import { installAcpModelPicker } from './model-picker.js'
import { acpModelGroup } from './model-options.js'
import { ApprovalFallback } from '../native-dsh/approval-ui.jsx'
import { replaceMethod } from '../native-dsh/replace-method.js'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { observeAcpPermission } from './permission-view.js'

const locale = 'harness.approval'
const labels = {
  zh: { ...changeLabels.zh, ...mcpInteractionLabels.zh, resume: '继续队列', recommended: '推荐', unavailable: '此会话的模型选项已变化，请重新选择。',
    waiting: '等待审批', permissions: '允许此工具操作？', cancel: '取消' },
  en: { ...changeLabels.en, ...mcpInteractionLabels.en, resume: 'Resume queue', recommended: 'Recommended', unavailable: 'Model options changed. Choose again.',
    waiting: 'Waiting for approval', permissions: 'Allow this tool operation?', cancel: 'Cancel' },
}
const composer = 'conversation.composer'
const configSlot = 'conversation.input.left'

function PermissionCard({ request, session, t }) {
  const [open, setOpen] = useState(false)
  const active = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function decide(optionId) {
    if (active.current) return
    active.current = true
    setPending(true)
    setError('')
    try {
      const result = await session.replyPermission(request.requestId, optionId)
      if (result.ok) return
      setError(result.error.message)
    } catch (failure) {
      setError(failure.message)
    }
    active.current = false
    setPending(false)
  }
  const { permission, toolCall, review } = request
  const input = toolCall.rawInput
  const changes = acpChanges(toolCall.content)
  const heading = <>
    {permission?.title ?? toolCall.title}
    {permission?.description && <p>{permission.description}</p>}
    {review && <p>{typeof review === 'string' ? review : review.reason ?? review.description ?? JSON.stringify(review)}</p>}
    {input && <pre>{typeof input === 'string' ? input : JSON.stringify(input, null, 2)}</pre>}
    {changes.length > 0 && <FileChangesRow files={changes.map(change => ({ path: change.path, edits: [change] }))}
      open={open} onToggle={() => setOpen(!open)} t={t} />}
  </>
  return <section data-acp-approval="">
    <ApprovalFallback request={{ kind: 'permissions', reason: heading }} pending={pending} t={t}>
      {request.options.map(option => <Button key={option.optionId} size="sm" variant="outline" disabled={pending}
        onClick={() => void decide(option.optionId)}>{option.name}</Button>)}
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => void decide()}>{t('cancel')}</Button>
    </ApprovalFallback>
    {error && <p role="alert">{error}</p>}
  </section>
}

function PermissionComposer({ matched, acpSourceSession: session, t }) {
  const requests = session.acpPermissions
  const pending = useSyncExternalStore(requests.subscribe, requests.getSnapshot)
  const request = pending.find(item => item.requestId === matched.key)
  if (request?.form) return <McpRequestCard key={request.requestId} t={t}
    request={{ ...request.form, key: request.requestId, requestId: request.requestId }}
    submit={({ action, content }) => session.replyForm(request.requestId, { action, content })} />
  return request && <PermissionCard key={request.requestId} {...{ request, session, t }} />
}

function ConfigOption({ option, session, t }) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function select(value) {
    setOpen(false)
    setSaving(true)
    setError('')
    try {
      const result = await session.setConfigOption(option.id, value)
      if (!result.ok) setError(result.error.message)
    } catch (failure) {
      setError(failure.message)
    } finally {
      setSaving(false)
    }
  }
  const values = optionChoices(option)
  const current = values.find(item => item.value === option.currentValue)?.name
  return <>
    {option.type === 'boolean' ? <Switch checked={option.currentValue} disabled={saving} label={option.name}
      title={option.description ?? option.name} onChange={value => void select(value)} /> :
      <Menu open={open} onClose={() => setOpen(false)} portal autoFocus side="top"
        items={values.map(item => ({ id: item.value, label: item.value === option._meta?.jetbrains?.air?.recommendedValue
          ? item.name + ' · ' + t('recommended') : item.name }))}
        selectedId={option.currentValue} onSelect={value => void select(value)}
        anchor={<Button size="sm" variant="ghost" disabled={saving} aria-haspopup="menu" aria-expanded={open}
          title={option.description ?? option.name} onClick={() => setOpen(!open)}>
          {current ? `${option.name} · ${current}` : option.name}
        </Button>} />}
    {error && <span role="alert">{error}</span>}
  </>
}

function ResumeQueue({ session, t }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function resume() {
    setPending(true)
    setError('')
    const result = await session.resumeQueue()
    if (!result.ok) setError(result.error.message)
    setPending(false)
  }
  return <>
    <Button size="sm" variant="outline" disabled={pending} onClick={resume}>{t('resume')}</Button>
    {error && <span role="alert">{error}</span>}
  </>
}

function ConfigControls({ acpSourceSession: session, nativeResume, t, useSession }) {
  const directory = session.acpConfigOptions
  const options = useSyncExternalStore(directory.subscribe, directory.getSnapshot)
  const paused = useSession(state => state.queuePaused && !state.subagent)
  const group = acpModelGroup(options)
  return <>
    {paused && !nativeResume && <ResumeQueue session={session} t={t} />}
    {options.filter(option => !option.permissionAgent && option.id !== group?.configId && option.id !== group?.effortId
      && (option.type === 'boolean' || option.type === 'select'))
      .map(option => <ConfigOption key={option.id} {...{ option, session, t }} />)}
  </>
}

/** 把 ACP 来源的原生选项和审批装到 DSH 现成的会话插槽。 */
export function installAcpControls(ctx, ownsSession) {
  installAcpCommands(ctx, ownsSession)
  installAntigravityToolRows(ctx)
  installAntigravityArtifacts(ctx)
  // OpenCode 的 inbox 支持撤回和转插话，不能改写已投递的正文。
  adaptSlot(ctx, 'conversation.input.dock', entry => entry.options.id === 'queue', (inject, Native) => ({
    inject,
    component: function AgentQueue(props) {
      const opencode = props.useSession(state => state.acpCapabilities?.opencode)
      return opencode ? <QueueDock {...props} allowEdit={false} /> : <Native {...props} />
    },
  }))
  // 极简 Host 没有原生 DSH 模型和权限服务。全局预热读取空目录，各会话按来源查询真实选项。
  if (globalThis.__DSH_CODEX_WEB_MODE__?.standalone) {
    ctx.inject(['remote.models'], scope => scope.effect(() =>
      replaceMethod(scope.get('remote.models'), 'catalog', async () => ({
        ok: true, value: { groups: [], failures: [], routableProviders: [] },
      }))))
    ctx.inject(['remote.permissionPresets'], scope => scope.effect(() =>
      replaceMethod(scope.get('remote.permissionPresets'), 'catalog', async () => ({
        ok: true, value: { options: [], defaultOptions: [] },
      }))))
    adaptSlot(ctx, 'settings.general.group.display.item', item => item.options.id === 'permission',
      () => ({ inject: () => ({}), component: () => null }))
  }
  ctx.effect(() => ctx.locale.register(locale, labels))
  ctx.inject(['sessions', 'modelDirectories'], scope => installAcpModelPicker(scope, ownsSession))
  ctx.inject(['uiSession', 'sessions'], scope => {
    const publish = scope.uiSession.registerPendingInteraction(() => 0.5)
    const installed = new WeakSet()
    scope.uiSession.provide({
      resolve(binding) {
        if (ownsSession(binding.sessionId) && !installed.has(binding)) {
          installed.add(binding)
          binding.ctx.effect(() => observeAcpPermission(binding.session.acpPermissions, binding.sessionId, publish))
        }
        return {}
      },
    })
    const sessionProps = id => ({ acpSourceSession: ownsSession(id) ? scope.sessions.binding(id)?.session : undefined })
    scope.slots.inject(composer, () => scope.slots.register({
      name: composer, id: 'acp-approval', locale, inject: sessionProps,
      select: ({ pendingInteraction }) => pendingInteraction?.acpPermission ? pendingInteraction : null,
    }, props => props.acpSourceSession ? <PermissionComposer {...props} /> : null))
    scope.slots.inject(configSlot, () => scope.slots.register({
      name: configSlot, id: 'acp-options', locale, order: 60,
      inject: id => ({ ...sessionProps(id), nativeResume: typeof scope.get('conversation')?.resumeQueue === 'function' }),
    }, props => props.acpSourceSession ? <ConfigControls {...props} /> : null))

    installAcpPermissionPicker(scope, ownsSession)
  })
}
