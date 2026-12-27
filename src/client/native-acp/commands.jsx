import { useEffect, useState, useSyncExternalStore } from 'react'
import { openGrokFeedback } from './feedback.js'
import { acpChanges } from './content.js'
import { FileChangesRow, changeLabels } from '../native-dsh/turn-changes.jsx'
import { commandLabels, openRenameMenu } from '../native-dsh/commands.jsx'
import { Status } from '../native-dsh/command-details.jsx'
import { CommandModal } from '../native-dsh/command-action.jsx'
import { ExportCommand } from '../native-dsh/session-export.jsx'
import { observe } from '../native-dsh/catalog.js'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { replaceMethod } from '../native-dsh/replace-method.js'
import { acpWorkspaceScope } from './workspace-id.js'
import { acpHistorySupport } from '../../shared/acp-history.js'
import { optionChoices } from '../../shared/acp-presets.js'

const locale = 'acp.commands'
const overlay = 'conversation.input.overlay'

// OpenCode 的工作模式就是原生 Agent。关闭计划时只能切到目录里实际可选的 build。
function planChange(session, caps) {
  const option = session.acpConfigOptions.getSnapshot().find(item => item.category === 'mode')
  if (!option) return
  const value = option.currentValue === 'plan' ? (caps?.opencode ? 'build' : 'default') : 'plan'
  if (optionChoices(option).some(item => item.value === value)) return { id: option.id, value }
}

function directoryFor(session, t) {
  const { commands, acpCapabilities: caps } = session.getSnapshot()
  const rows = new Map((commands ?? []).map(command => [command.name, {
    ...command, description: command.description ?? command.name,
    ...(command.input && { input: { hint: command.input.hint ?? '', attachments: true } }),
  }]))
  const add = (name, hint) => rows.set(name, { name, description: t(name + '.description'), ...(hint && { input: { hint } }) })
  if (caps?.agentHost && rows.has('compact')) add('compact')
  if (caps?.opencode && rows.has('compact')) rows.set('compact', { name: 'compact', description: t('compact') })
  if (caps?.grok) rows.set('feedback', { name: 'feedback', description: t('feedback'), input: { hint: '' } })
  add('status')
  add('export')
  if (acpHistorySupport(caps).rename) add('rename')
  if (caps?.goalActions?.includes('set')) add('goal', t('goal'))
  if (!rows.has('plan') && planChange(session, caps)) add('plan')
  return [...rows.values()]
}

function SessionStatus({ session, t, ...props }) {
  const [extra, setExtra] = useState({})
  const [showChanges, setShowChanges] = useState(false)
  const options = useSyncExternalStore(session.acpConfigOptions.subscribe, session.acpConfigOptions.getSnapshot)
  const { usage, tier, acpManagement } = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const liveStatus = acpManagement?.attached && (acpManagement.grok || acpManagement.agentHost || acpManagement.opencode)
  useEffect(() => {
    if (!liveStatus) return
    const owner = new AbortController()
    session.readStatus(owner.signal).then(value => { if (!owner.signal.aborted) setExtra(value) }).catch(() => {})
    return () => owner.abort()
  }, [liveStatus, session])
  const selected = category => options.find(option => option.category === category)?.currentValue
  const current = extra.usage ?? usage
  const total = current?.totalTokens ?? current?.total_tokens
  const files = extra.changes ? acpChanges(extra.changes).map(change => ({ path: change.path, edits: [change] }))
    : Array.from(Map.groupBy(extra.hunks ?? [], hunk => hunk.path), ([path, diffs]) => ({ path, edits: [{ diffs }] }))
  return <>
    <Status {...props} t={t} info={{ model: selected('model') ?? extra.model, reasoningEffort: selected('thought_level') }} />
    {files.length > 0 && <FileChangesRow files={files} t={t} open={showChanges} onToggle={() => setShowChanges(!showChanges)} />}
    {tier && <p>{tier}</p>}
    {extra.context?.total > 0 && <p>{t('context')} {extra.context.used} / {extra.context.total}</p>}
    {total != null && <p>{t('used')} {total.toLocaleString()}</p>}
  </>
}

function CommandOverlay({ acpSession: session, ...props }) {
  const command = useSyncExternalStore(session.commandDialog.subscribe, session.commandDialog.getSnapshot)
  useEffect(() => () => session.commandDialog.set(null), [session])
  const onClose = () => session.commandDialog.set(null)
  if (command === 'export') return <ExportCommand {...props} command={command} threadId={acpWorkspaceScope(session.sessionId)}
    sessionId={session.sessionId} onClose={onClose} />
  return command === 'status' && <CommandModal command={command} t={props.t} onClose={onClose}>
    <SessionStatus {...props} session={session} sessionId={session.sessionId} threadId={session.nativeId} />
  </CommandModal>
}

async function execute(scope, session, line, attachments, t) {
  const [token] = line.trim().split(/\s+/)
  const args = line.slice(token.length).trim()
  const caps = session.getSnapshot().acpCapabilities
  if (token === '/compact' && caps?.opencode && (args || attachments.length)) {
    return { ok: false, error: { message: t('compactOnly') } }
  }
  if (token === '/compact' && (caps?.agentHost || caps?.opencode) && !args) {
    await session.manage({ operation: 'compact' })
    return { ok: true }
  }
  if (token === '/feedback' && caps?.grok) return openGrokFeedback(session, args)
  if (!args && (token === '/status' || token === '/export')) session.commandDialog.set(token.slice(1))
  else if (token === '/rename' && acpHistorySupport(caps).rename) {
    if (args) return session.rename(args)
    await openRenameMenu(scope, session.sessionId)
  } else if (token === '/goal' && caps?.goalActions?.includes('set') && args) {
    return session.changeGoal(args === 'clear' ? 'clear' : 'set', args)
  } else if (token === '/plan' && !args && !session.getSnapshot().commands.some(item => item.name === 'plan')) {
    const option = planChange(session, caps)
    if (option) return session.setConfigOption(option.id, option.value)
    return { ok: false, error: { message: t('plan.changeFailed') } }
  } else return session.prompt([{ type: 'text', text: line.trimEnd() }, ...attachments], 'queue')
  return { ok: true }
}

/** 命令仍由 DSH 的目录负责提示与参数领取。只在 ACP 会话接管执行，避免转发到原生 DSH。 */
export function installAcpCommands(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, {
    zh: { ...changeLabels.zh, ...commandLabels.zh, feedback: '向 Grok 提交反馈', 'goal.description': '设置当前会话的目标',
      compactOnly: '请单独发送 /compact，OpenCode 压缩时不支持附带消息或附件。' },
    en: { ...changeLabels.en, ...commandLabels.en, feedback: 'Send feedback to Grok', 'goal.description': 'Set a goal for this session',
      compactOnly: 'Send /compact on its own. OpenCode cannot include messages or attachments during compaction.' },
  }))
  const t = ctx.locale.bind(locale)
  ctx.inject(['sessions', 'commandUi', 'contextMenus', 'uiSession'], scope => {
    const { commandUi, sessions } = scope
    const directory = commandUi.directory
    const fetch = directory.fetchCommands
    const original = commandUi.execute
    scope.effect(() => replaceMethod(directory, 'fetchCommands', function (id) {
      if (!ownsSession(id)) return fetch.call(this, id)
      const session = sessions.binding(id)?.session
      return Promise.resolve(session ? directoryFor(session, t) : [])
    }))
    scope.effect(() => replaceMethod(commandUi, 'execute', async function (target, line, attachments = []) {
      if (!ownsSession(target.sessionId)) return original.call(this, target, line, attachments)
      const session = sessions.binding(target.sessionId)?.session
      if (!session) throw new Error(t('unavailable'))
      const result = await execute(scope, session, line, attachments, t)
      return result.ok ? { kind: 'success' } : { kind: 'error', text: result.error.message }
    }))
    const installed = new WeakSet()
    scope.uiSession.provide({
      resolve(binding) {
        if (ownsSession(binding.sessionId) && !installed.has(binding)) {
          installed.add(binding)
          const { session, sessionId } = binding
          let last
          const refresh = () => {
            const next = JSON.stringify(directoryFor(session, t))
            if (last !== next) { last = next; directory.resetSession(sessionId) }
          }
          binding.ctx.effect(() => { refresh(); return session.subscribe(refresh) })
        }
        return {}
      },
    })
    scope.slots.inject(overlay, () => scope.slots.register({
      name: overlay, id: 'acp-command-details', locale,
      inject: id => ({ acpSession: ownsSession(id) ? sessions.binding(id)?.session : undefined }),
    }, props => props.acpSession ? <CommandOverlay key={props.acpSession.sessionId} {...props} /> : null))
    adaptSlot(scope, 'conversation.input.dock', entry => entry.options.id === 'goal', (inject, Native) => ({
      inject(id, ...args) {
        const session = ownsSession(id) && sessions.binding(id)?.session
        if (!session) return inject(id, ...args) ?? {}
        const goalActivation = observe(session.projections.faceOf('goal'), value =>
          session.getSnapshot().acpCapabilities?.grok && value?.goal
            ? { id: value.goal.id, revision: value.goal.revision, activation: 'armed' } : {})
        return { hooks: { goalActivation }, onEdit: text => session.changeGoal('set', text),
          onPause: () => session.changeGoal('pause'), onResume: () => session.changeGoal('resume'),
          onClear: () => session.changeGoal('clear') }
      },
      component: Native,
    }))
  })
}
