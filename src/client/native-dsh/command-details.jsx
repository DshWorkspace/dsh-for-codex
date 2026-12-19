import { Button, Input, PathLabel, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { useEffect, useId, useRef, useState } from 'react'
import { CommandButton, CommandModal, commandUnavailable, fieldLayout, textAreaStyle, useCommandAction, useCommandInfo } from './command-action.jsx'
import { ExportCommand } from './session-export.jsx'
import { GoalBudget } from './goal-command.jsx'
import { nativeSessionCwd } from './catalog.js'

const reviewValues = { uncommittedChanges: null, baseBranch: 'branch', commit: 'sha', custom: 'instructions' }
const reviewChoice = { display: 'flex', alignItems: 'center', gap: 8 }

function Terminals({ terminals, t }) {
  if (!terminals) return <p>{t('terminalsUnavailable')}</p>
  if (terminals.length === 0) return <p>{t('noTerminals')}</p>
  return <ul>{terminals.map(terminal => <li key={terminal.processId}>
    <code>{terminal.command}</code>{terminal.cwd && <>{' '}<PathLabel path={terminal.cwd} /></>}
  </li>)}</ul>
}

export function Status({ info, sessionId, threadId, useSessions, useProjection, t }) {
  const cwd = useSessions(sessions => nativeSessionCwd(sessions.byId[sessionId]))
  const usage = useProjection('contextPressure')
  return <dl>
    <dt>{t('session')}</dt><dd><code>{threadId}</code></dd>
    {cwd && <><dt>{t('cwd')}</dt><dd><PathLabel path={cwd} /></dd></>}
    {info?.model && <><dt>{t('model')}</dt><dd>{info.model}</dd></>}
    {info?.reasoningEffort && <><dt>{t('effort')}</dt><dd>{info.reasoningEffort}</dd></>}
    {usage && <><dt>{t('context')}</dt><dd>
      <Pill>{Math.min(100, Math.round(usage.pressureTokens / usage.contextWindow * 100))}%</Pill>
      {' '}{usage.pressureTokens.toLocaleString()} / {usage.contextWindow.toLocaleString()} tokens
    </dd></>}
  </dl>
}

function ReadOnlyCommand({ command, onClose, sessionId, threadId, useSessions, useProjection, t }) {
  const { info, error } = useCommandInfo(threadId, command)
  return <CommandModal {...{ command, onClose, t, error }} unavailable={!info && !error ? 'loading' : undefined}>
    {command === 'status' && <Status {...{ info, sessionId, threadId, useSessions, useProjection, t }} />}
    {command === 'ps' && info && <Terminals terminals={info.terminals} t={t} />}
  </CommandModal>
}

function turnUnavailable(state) {
  return commandUnavailable(state) ?? (state.live.status?.type === 'active' || state.running ? 'busy' : undefined)
}

/** Host 确认登记后，入口跟随会话而非当前浏览器的草稿。 */
export function CompactChip({ controls, useSession, t }) {
  const phase = useSession(state => state.compactFollowup?.phase)
  return phase && <Button size="sm" variant="outline" onClick={() => controls.commandRequest.set({ command: 'compact' })}>
    {t(`compact.${phase}`)}
  </Button>
}

function CompactCommand({ command, onClose, session, threadId, useSession, t }) {
  const followup = useSession(state => state.compactFollowup)
  const displayed = useRef(followup)
  const [text, setText] = useState('')
  const [id] = useState(() => randomUUID())
  const body = text.trim()
  const busy = useSession(state => state.running || state.live.status?.type === 'active')
  const unavailable = useSession(state => commandUnavailable(state) ?? (state.blank ? 'blank' : undefined))
  const archived = useSession(state => state.archived)
  const { error, pending, submit } = useCommandAction(session, archived, threadId, !followup)
  useEffect(() => {
    if (displayed.current && !followup) onClose()
    displayed.current = followup
  }, [followup, onClose])
  if (followup) {
    const { phase, clientUserMessageId, files, images } = followup
    const check = phase === 'uncertain'
    const act = action => submit({ action, clientUserMessageId }, result => {
      if (!result.followup || result.followup.phase !== 'uncertain') onClose()
    })
    return <CommandModal {...{ command, onClose, t, error, pending }} description={t(`compact.${phase}`)}
      footer={<>
        <Button variant="outline" disabled={pending || phase === 'sending'} onClick={() => act('compact-cancel')}>
          {t(check ? 'compact.dismiss' : 'compact.cancel')}
        </Button>
        {(check || phase === 'failed') && <CommandButton action={check ? 'compact.check' : 'compact.retry'}
          archived={archived && !check} t={t} variant="primary" disabled={pending || !!unavailable}
          onClick={() => act('compact-retry')} />}
      </>}>
      <textarea aria-label={t('compact.send')} rows={3} style={textAreaStyle} readOnly value={followup.text} />
      {files.map((file, index) => <p key={index}>{file}</p>)}
      {images > 0 && <p>{t('compact.images', { count: images })}</p>}
      {followup.error && <p role="alert">{followup.error}</p>}
    </CommandModal>
  }
  const disabled = Boolean(unavailable || pending || (busy && !body))
  function run() {
    submit({ action: 'compact', ...(body && { clientUserMessageId: id, ...session.compactTarget(),
      input: [{ type: 'text', text: body }] }) }, onClose)
  }
  return <CommandModal {...{ command, onClose, t, error, pending, unavailable }} description={t('compact.detail')}
    footer={<CommandButton action={body ? 'compact.send' : 'compact.run'} variant="primary" {...{ archived, t, disabled }}
      data-modal-autofocus={disabled ? undefined : ''} onClick={run} />}>
    <label style={fieldLayout}>{t('compact.input')}
      <textarea rows={3} style={textAreaStyle} value={text} disabled={pending || !!unavailable}
        onChange={event => setText(event.currentTarget.value)} />
    </label>
    {busy && !unavailable && <p role="status">{t('compact.busy')}</p>}
  </CommandModal>
}

function ReviewCommand({ command, onClose, session, threadId, useSession, t }) {
  const unavailable = useSession(turnUnavailable)
  const archived = useSession(state => state.archived)
  const { error, pending, submit } = useCommandAction(session, archived, threadId)
  const [target, setTarget] = useState('uncommittedChanges')
  const [values, setValues] = useState({})
  const form = useId()
  const field = reviewValues[target]
  const value = values[target] ?? ''
  const disabled = Boolean(unavailable || pending || (field && !value.trim()))
  function review(event) {
    event.preventDefault()
    if (disabled) return
    submit({ action: 'review', target: { type: target, ...(field && { [field]: value.trim() }) } }, onClose)
  }
  const setValue = event => setValues({ ...values, [target]: event.target.value })

  return <CommandModal {...{ command, onClose, t, error, pending, unavailable }} description={t('review.detail')}
    footer={<CommandButton type="submit" form={form} action="review.run" variant="primary" {...{ archived, t, disabled }} />}>
    <form id={form} style={{ ...fieldLayout, gap: 12 }} onSubmit={review}>
      <div role="radiogroup" aria-label={t('review.target')} style={fieldLayout}>
        {Object.keys(reviewValues).map(type => <label key={type} style={reviewChoice}>
          <input type="radio" name={form} checked={target === type} disabled={pending}
            onChange={() => setTarget(type)} data-modal-autofocus={type === 'uncommittedChanges' ? '' : undefined} />
          {t(`review.${type}`)}
        </label>)}
      </div>
      {field && <label style={fieldLayout}>
        {t(`review.${field}`)}
        {target === 'custom'
          ? <textarea rows={3} style={textAreaStyle} {...{ value }} onChange={setValue} disabled={pending} />
          : <Input key={field} {...{ value }} onChange={setValue} disabled={pending} />}
      </label>}
    </form>
  </CommandModal>
}

/** 在原生输入栏弹层中按命令类型挂载对应表单，表单状态随这次打开保留。 */
export function CommandDetails(props) {
  switch (props.command) {
    case 'goal-budget': return <GoalBudget {...props} />
    case 'export': return <ExportCommand {...props} />
    case 'compact': return <CompactCommand {...props} />
    case 'review': return <ReviewCommand {...props} />
    default: return <ReadOnlyCommand {...props} />
  }
}
