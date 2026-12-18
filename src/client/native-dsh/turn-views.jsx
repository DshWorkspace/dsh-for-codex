import { useCallback, useSyncExternalStore } from 'react'
import { TrajectoryView } from '@deepseek-ai/dsh-client-ui-trajectory/src/client/TrajectoryView.tsx'
import { trajectoryTurnNumber } from '../native-chat/trajectory.js'
import { adaptSlot } from './slot-adapter.js'
import { codexNativeSessionId } from './codex-session-id.js'
import { acpWorkspaceIdentity } from '../native-acp/workspace-id.js'
import { CodexStats, statsLabels } from './stats-view.jsx'

const locale = 'codex.turns'
const labels = {
  zh: { ...statsLabels.zh, loaded: '已加载第 {turn} 轮', loadedShort: '已加载 #{turn}', unknown: '轮次未知', toggleLoaded: '展开或折叠已加载第 {turn} 轮' },
  en: { ...statsLabels.en, loaded: 'Loaded turn {turn}', loadedShort: 'Loaded #{turn}', unknown: 'Unknown turn', toggleLoaded: 'Expand or collapse loaded turn {turn}' },
}

function turnTitle(number, hasMore, label, t, key = 'turn.label') {
  if (number === undefined) return label('unknown')
  if (hasMore) return label(key === 'turn.toggle.aria' ? 'toggleLoaded' : 'loaded', { turn: number })
  return t(key, { turn: number })
}

function CodexTrajectory({ eventSource, label, native: Native, t, ...props }) {
  const window = useSyncExternalStore(eventSource.subscribe, eventSource.getSnapshot)
  const coordinates = window.readCodexTrajectory?.()
  const firstTurn = coordinates?.firstTurn
  const { hasMore } = window
  const labelTurn = useCallback(turn => {
    const number = trajectoryTurnNumber(firstTurn, turn)
    const compact = number === undefined ? '—' : hasMore ? label('loadedShort', { turn: number }) : `#${number}`
    return { title: turnTitle(number, hasMore, label, t), compact }
  }, [firstTurn, hasMore, label, t])
  return coordinates
    ? <TrajectoryView {...props} t={t} locateTool={coordinates.locateTool} labelTurn={labelTurn} />
    : <Native {...props} t={t} />
}

function Stats({ eventSource, label, native: Native, t, ...props }) {
  // 统计表只需跟随窗口起点和分页状态，流式文字不应触发整表重绘。
  const readFirst = () => eventSource.getSnapshot().readCodexTrajectory().firstTurn
  const readMore = () => eventSource.getSnapshot().hasMore
  const firstTurn = useSyncExternalStore(eventSource.subscribe, readFirst, readFirst)
  const hasMore = useSyncExternalStore(eventSource.subscribe, readMore, readMore)
  function statsText(key, values) {
    if (key !== 'turn.label' && key !== 'turn.toggle.aria') return t(key, values)
    return turnTitle(trajectoryTurnNumber(firstTurn, values.turn), hasMore, label, t, key)
  }
  return <CodexStats {...props} eventSource={eventSource} label={label} t={statsText} />
}

/** 轨迹和统计共用窗口编号，原生记录、折叠状态和翻页锚点保留稳定的事件坐标。 */
export function installTurnViews(ctx, aggregate = false) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  ctx.inject(['sessions'], scope => {
    for (const [id, View] of [['trajectory', CodexTrajectory], ['stats', Stats]]) {
      adaptSlot(scope, 'conversation.view', entry => entry.options.id === id, (inject, Native) => ({
        inject: (sessionId, ...args) => {
          const props = inject(sessionId, ...args)
          if (aggregate && acpWorkspaceIdentity(sessionId)) {
            return id === 'stats' ? { ...props, acpEvents: scope.sessions.binding(sessionId)?.eventSource } : props
          }
          if (aggregate && codexNativeSessionId(sessionId) === undefined) return props
          return { ...props, codexEventSource: scope.sessions.binding(sessionId)?.eventSource }
        },
        component: ({ codexEventSource, acpEvents, ...props }) => acpEvents
          ? <CodexStats {...props} eventSource={acpEvents} acp label={label} />
          : codexEventSource
          ? <View {...props} eventSource={codexEventSource} label={label} native={Native} />
          : <Native {...props} />,
      }))
    }
  })
}
