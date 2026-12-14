import { IconCodeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { observe } from './catalog.js'
import { writeThreadAction } from '../api.js'

const locale = 'codex.backgroundTerminals'
const terminalLabels = {
  zh: { title: '后台任务', running: '{count} 个后台进程运行中' },
  en: { title: 'Background tasks', running: 'Running background processes: {count}' },
}

const visuallyHidden = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }
const runningIndicatorColor = 'var(--dsw-alias-state-business-primary)'

function RunningCount({ sessionId, useBackgroundTerminals, t }) {
  const count = useBackgroundTerminals(state => state.get(sessionId)?.length ?? 0)
  return count > 0 && <span style={{ color: 'var(--dsw-alias-hovercard-label-secondary)', fontSize: 12, lineHeight: '16px' }}>
    {t('running', { count })}
  </span>
}

function SidebarIndicator({ sessionId, useBackgroundTerminals, t }) {
  const count = useBackgroundTerminals(state => state.get(sessionId)?.length ?? 0)
  // 行尾插槽在时间之后声明，只把这个蓝点排到时间前面。
  return count > 0 && <span style={{ order: -1, display: 'inline-flex', width: 14, justifyContent: 'center' }}>
    <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: runningIndicatorColor }} />
    <span style={visuallyHidden}>{t('running', { count })}</span>
  </span>
}

/** 面板持有会话时才订阅快照。收起后的计数和展开时的列表共享同一条活动来源。 */
export function registerTaskActivity(ctx, id, title, observeTasks) {
  ctx.inject(['sessionPanelActivities'], scope => {
    scope.effect(() => scope.sessionPanelActivities.register({ id, title, order: 300, observe: observeTasks }))
  })
  const name = 'conversation.session.panel.activity.icon'
  ctx.slots.inject(name, () => ctx.slots.register({ name, key: id }, () => <IconCodeOutlineRegular size={16} />))
}

/** 共用目录流中的原生进程快照。侧栏的行只读取自己的线程。 */
export function installBackgroundTerminals(ctx, backgroundTerminals, nativeThreadId = id => id) {
  ctx.effect(() => ctx.locale.register(locale, terminalLabels))
  const t = ctx.locale.bind(locale)
  registerTaskActivity(ctx, 'codex-background-terminals', () => t('title'), sessionId => {
    const threadId = nativeThreadId(sessionId)
    return observe(backgroundTerminals, byThread => (byThread.get(threadId) ?? []).map(({ processId, command, cwd }) => ({
      id: String(processId), status: 'running', text: command, details: { description: cwd },
      // DSH 负责二次确认、停止中的反馈及失败提示。写入时始终传原生线程和进程 ID。
      onStop: async () => { await writeThreadAction({ action: 'terminate-background-terminal', threadId, processId }) },
    })))
  })
  const slots = [
    ['sidebar.session.row.trailing', SidebarIndicator],
    ['sidebar.session.row.hover', RunningCount],
  ]
  for (const [name, Component] of slots) {
    ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'codex-background-terminals', locale,
      inject: () => ({ hooks: { backgroundTerminals } }),
    }, props => {
      const threadId = nativeThreadId(props.sessionId)
      return threadId === undefined ? null : <Component {...props} sessionId={threadId} />
    }))
  }
}
