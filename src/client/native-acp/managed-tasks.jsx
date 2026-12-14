import { Button, IconCodeOutlineRegular, Input, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef, useState } from 'react'
import { observe } from '../native-dsh/catalog.js'
import { registerTaskActivity } from '../native-dsh/background-terminals.jsx'

const locale = 'acp.tasks'
const labels = {
  zh: { stop: '停止', stopCommand: '停止后台命令 {command}', confirm: '确认停止', stopping: '正在停止…',
    title: '后台任务与子 Agent', refresh: '刷新', inspect: '查看', message: '发给子 Agent',
    queue: '排队', steer: '插话', partial: '部分任务未能读取。', empty: '当前没有运行中的后台任务。', truncated: '输出已截断。',
    progress: '{turns} 轮 · {calls} 次工具调用 · {tokens} token' },
  en: { stop: 'Stop', stopCommand: 'Stop background command {command}', confirm: 'Confirm stop', stopping: 'Stopping…',
    title: 'Background tasks and subagents', refresh: 'Refresh', inspect: 'Inspect', message: 'Message subagent',
    queue: 'Queue', steer: 'Steer', partial: 'Some tasks could not be read.', empty: 'No active background tasks.', truncated: 'Output truncated.',
    progress: '{turns} turns · {calls} tool calls · {tokens} tokens' },
}

/** 后台任务停止一律经过二次确认，交给该条目所属的会话执行。 */
function TerminalRow({ terminal, t, stop, children }) {
  const [phase, setPhase] = useState('idle')
  useEffect(() => {
    if (phase !== 'confirm') return
    const timeout = setTimeout(() => setPhase('idle'), 3000)
    return () => clearTimeout(timeout)
  }, [phase])

  async function pressStop() {
    if (phase === 'idle') {
      setPhase('confirm')
      return
    }
    setPhase('stopping')
    try {
      await stop()
    } finally {
      setPhase('idle')
    }
  }

  return <div>
    <div data-session-panel-row="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden><IconCodeOutlineRegular size={16} /></span>
        <span data-row-part="lines">
          <code data-row-part="content" title={terminal.command}>{terminal.command}</code>
          {terminal.cwd && <span data-row-part="detail"><PathLabel path={terminal.cwd} /></span>}
        </span>
      </span>
      {terminal.canStop !== false && <Button data-row-part="trailing" size="sm" variant="outline" onClick={pressStop} disabled={phase === 'stopping'}
        aria-label={phase === 'idle' ? t('stopCommand', { command: terminal.command }) : t(phase)}>
        {t(phase === 'idle' ? 'stop' : phase)}
      </Button>}
    </div>
    {children}
  </div>
}

function TaskRow({ task, session, refresh, t }) {
  const [text, setText] = useState('')
  const [details, setDetails] = useState()
  const [error, setError] = useState()
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const { id, kind } = task
  async function request(operation, queue) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setError()
    try {
      const result = await session.manage({ operation, kind, id, ...(operation === 'message' && { text, queue }) })
      if (operation === 'inspect') setDetails(result)
      if (operation === 'message') setText('')
      if (operation === 'stop') refresh()
    } catch (failure) {
      setError(failure.message)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return <TerminalRow terminal={{ ...task, command: task.command || id }} stop={() => request('stop')} t={t}>
    {task.canRead && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void request('inspect')}>{t('inspect')}</Button>}
    {details?.status && <span>{details.status}</span>}
    {details?.turnCount != null && <p>{t('progress', {
      turns: details.turnCount, calls: details.toolCallCount, tokens: details.tokensUsed,
    })}</p>}
    {details?.toolsUsed?.length > 0 && <p>{details.toolsUsed.join(', ')}</p>}
    {details?.output && <pre>{details.output}</pre>}
    {details?.truncated && <p>{t('truncated')}</p>}
    {task.canSend && <>
      <Input aria-label={t('message')} placeholder={t('message')} value={text} disabled={busy}
        onChange={event => setText(event.target.value)} />
      {[true, false].map(queue => <Button key={String(queue)} size="sm" variant="outline" disabled={busy || !text.trim()}
        onClick={() => void request('message', queue)}>{t(queue ? 'queue' : 'steer')}</Button>)}
    </>}
    {error && <p role="alert">{error}</p>}
  </TerminalRow>
}

function Tasks({ session, useSession, t }) {
  const management = useSession(state => state.acpManagement)
  const [result, setResult] = useState()
  const [error, setError] = useState()
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(previous => previous + 1)
  // Grok 未逐个声明子 Agent、终端和任务查询。只在打开面板或任务成员变化时请求一次。
  const grok = management?.grok && management.attached
  const members = JSON.stringify(management?.tasks.map(({ kind, id }) => [kind, id]))
  useEffect(() => {
    if (!grok) return
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError()
    void session.manage({ operation: 'tasks' }, signal).then(value => {
      if (!signal.aborted) setResult(value)
    }, failure => {
      if (!signal.aborted) setError(failure.message)
    }).finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [session, grok, members, revision])
  const tasks = grok && result ? result.tasks : management?.tasks ?? []
  if (!grok && !tasks.length) return null
  return <>
    {grok && <Button size="sm" variant="ghost" disabled={loading} onClick={refresh}>{t('refresh')}</Button>}
    {error && <p role="alert">{error}</p>}
    {result?.partial && <p role="status">{t('partial')}</p>}
    {!loading && result && !tasks.length && !error && !result.partial && <p>{t('empty')}</p>}
    {tasks.map(task => <TaskRow key={JSON.stringify([task.kind, task.id])} {...{ task, session, refresh, t }} />)}
  </>
}

/** 任务列表沿用 DSH 会话面板。切换会话会卸载旧面板和未完成的查询。 */
export function installManagedTasks(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  const name = 'conversation.session.panel.section'
  const activityId = 'acp-tasks'
  ctx.inject(['sessions'], scope => {
    const sessionFor = id => ownsSession(id) ? scope.sessions.binding(id)?.session : undefined
    const inject = id => ({ managedSession: sessionFor(id) })
    // 同名自定义分栏保留按需查询、查看输出和给子 Agent 发消息。面板收起时只观察已有事件。
    registerTaskActivity(scope, activityId, () => t('title'), id => {
      const session = sessionFor(id)
      if (!session) return { getSnapshot: () => [], subscribe: () => () => {} }
      return observe(session, state => (state.acpManagement?.tasks ?? []).map(task => ({
        id: JSON.stringify([task.kind, task.id]), status: 'running', text: task.command || task.id,
      })))
    })
    scope.slots.inject(name, () => scope.slots.register({
      name, id: activityId, order: 300, locale, label: () => t('title'), inject,
    }, props => props.managedSession
      ? <Tasks key={props.managedSession.sessionId} session={props.managedSession} {...props} /> : null))
  })
}
