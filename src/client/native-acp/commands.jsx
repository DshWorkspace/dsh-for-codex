import { useEffect, useState, useSyncExternalStore } from 'react'
import { openGrokFeedback } from './feedback.js'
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

const locale = 'acp.commands'
const overlay = 'conversation.input.overlay'

function directoryFor(session, t) {
  const { commands, acpCapabilities: caps } = session.getSnapshot()
  const rows = new Map((commands ?? []).map(command => [command.name, {
    ...command, description: command.description ?? command.name,
    ...(command.input && { input: { hint: command.input.hint ?? '', attachments: true } }),
  }]))
  const add = (name, hint) => rows.set(name, { name, description: t(name + '.description'), ...(hint && { input: { hint } }) })
  if (caps?.grok) rows.set('feedback', { name: 'feedback', description: t('feedback'), input: { hint: '' } })
  add('status')
  add('export')
  if (acpHistorySupport(caps).rename) add('rename')
  if (caps?.goalActions?.includes('set')) add('goal', t('goal'))
  if (session.acpConfigOptions.getSnapshot().some(option => option.category === 'mode'
    && option.options?.some(item => item.value === 'plan')) && !rows.has('plan')) add('plan')
  return [...rows.values()]
}

function SessionStatus({ session, t, ...props }) {
  const [extra, setExtra] = useState({})
  const [showChanges, setShowChanges] = useState(false)
  const options = useSyncExternalStore(session.acpConfigOptions.subscribe, session.acpConfigOptions.getSnapshot)
  const { usage, tier, acpManagement } = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const grok = acpManagement?.grok && acpManagement.attached
  useEffect(() => {
    if (!grok) return
    const owner = new AbortController()
    session.readStatus(owner.signal).then(value => { if (!owner.signal.aborted) setExtra(value) }).catch(() => {})
    return () => owner.abort()
  }, [grok, session])
  const selected = category => options.find(option => option.category === category)?.currentValue
  const current = extra.usage ?? usage
  const total = current?.totalTokens ?? current?.total_tokens
  const files = Array.from(Map.groupBy(extra.hunks ?? [], hunk => hunk.path), ([path, diffs]) => ({ path, edits: [{ diffs }] }))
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

async function execute(scope, session, line, attachments) {
  const [token] = line.trim().split(/\s+/)
  const args = line.slice(token.length).trim()
  const caps = session.getSnapshot().acpCapabilities
  if (token === '/feedback' && caps?.grok) return openGrokFeedback(session, args)
  if (!args && (token === '/status' || token === '/export')) session.commandDialog.set(token.slice(1))
  else if (token === '/rename' && acpHistorySupport(caps).rename) {
    if (args) return session.rename(args)
    await openRenameMenu(scope, session.sessionId)
  } else if (token === '/goal' && caps?.goalActions?.includes('set') && args) {
    return session.changeGoal(args === 'clear' ? 'clear' : 'set', args)
  } else if (token === '/plan' && !args && !session.getSnapshot().commands.some(item => item.name === 'plan')) {
    const option = session.acpConfigOptions.getSnapshot().find(item => item.category === 'mode')
    return session.setConfigOption(option.id, option.currentValue === 'plan' ? 'default' : 'plan')
  } else return session.prompt([{ type: 'text', text: line.trimEnd() }, ...attachments], 'queue')
  return { ok: true }
}

/** 命令仍由 DSH 的目录负责提示与参数领取。只在 ACP 会话接管执行，避免转发到原生 DSH。 */
export function installAcpCommands(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, {
    zh: { ...changeLabels.zh, ...commandLabels.zh, feedback: '向 Grok 提交反馈', 'goal.description': '设置当前会话的目标' },
    en: { ...changeLabels.en, ...commandLabels.en, feedback: 'Send feedback to Grok', 'goal.description': 'Set a goal for this session' },
  }))
  // DSH 的 /model 弹窗从 modelDirectories 读取，与左侧的 ACP 选项使用同一个来源。
  ctx.inject(['modelDirectories', 'sessions'], scope => scope.effect(() => {
    const directories = scope.modelDirectories
    const original = directories.directoryFor
    return replaceMethod(directories, 'directoryFor', function (id) {
      if (!ownsSession(id)) return original.call(this, id)
      const session = scope.sessions.binding(id)?.session
      if (!session) throw new Error(t('unavailable'))
      const store = observe(session.acpConfigOptions, options => {
        const option = options.find(item => item.category === 'model' || item.id === 'model')
        const models = option?.options?.flatMap(group => group.options ?? [group])
          .map(item => ({ id: item.value, name: item.name })) ?? []
        return { current: option ? { model: option.currentValue, provider: id } : null, failures: [],
          groups: option ? [{ id, name: option.name, models }] : [], configId: option?.id }
      })
      return { store, load: async () => store.getSnapshot(),
        select: ({ model }) => session.setConfigOption(store.getSnapshot().configId, model) }
    })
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
      const result = await execute(scope, session, line, attachments)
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
