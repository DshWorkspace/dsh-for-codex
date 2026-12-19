import { IconWarningOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { describeLiveStatus, installUnreadStatus, publishPendingStatus } from './live-status.js'
import { codexNativeSessionId } from './codex-session-id.js'

const header = 'conversation.session.header.utilities'
const dock = 'conversation.input.dock'
const locale = 'codex.session.status'
const dictionaries = {
  zh: {
    'agy.waiting': '等待 Antigravity 更新…', 'agy.background': '等待后台任务', 'agy.finishing': '等待 Antigravity 收尾',
    'agy.retry': '{reason}，正在重试', 'agy.attempt': '{reason}，第 {attempt} 次尝试失败，正在重试',
    'agy.delay': '{reason}，第 {attempt} 次尝试失败，等待 {seconds} 秒后重试',
    'agy.failure': '{reason}，等待结束回执', 'agy.timeout': '响应超时', 'agy.network': '网络异常',
    'agy.auth': '认证失败', 'agy.quota': '限流或额度不足', 'agy.invalid': '模型回复无效',
    'agy.service': '模型服务暂不可用', 'agy.failed': '请求失败',
    'mode.connecting': '连接 Codex…',
    'mode.history': 'Codex 历史',
    reconnecting: 'Codex 实时同步中断，正在重连…',
    'activity.failed': '上一轮失败',
    'activity.systemError': '会话异常',
  },
  en: {
    'agy.waiting': 'Waiting for Antigravity…', 'agy.background': 'Waiting for background tasks', 'agy.finishing': 'Waiting for final reply',
    'agy.retry': '{reason}. Retrying…', 'agy.attempt': '{reason}. Attempt {attempt} failed. Retrying…',
    'agy.delay': '{reason}. Attempt {attempt} failed. Retrying after {seconds}s',
    'agy.failure': '{reason}. Waiting for acknowledgement…', 'agy.timeout': 'Response timed out', 'agy.network': 'Connection failed',
    'agy.auth': 'Authentication failed', 'agy.quota': 'Rate or quota limit reached', 'agy.invalid': 'Invalid model response',
    'agy.service': 'Model service unavailable', 'agy.failed': 'Request failed',
    'mode.connecting': 'Connecting to Codex…',
    'mode.history': 'Codex history',
    reconnecting: 'Codex live sync interrupted. Reconnecting…',
    'activity.failed': 'Last turn failed',
    'activity.systemError': 'Session error',
  },
}

const styles = `
  /* 与 DSH 输入栏用相同的侧边留白，让卡片宽度在同样大的容器内计算。 */
  .codex-sync-notice-wrap {
    padding-inline: var(--dsh-composer-side-clearance);
  }
  .codex-sync-notice {
    box-sizing: border-box;
    width: 100%;
    max-width: var(--dsh-composer-card-max-width);
    margin-inline: auto;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
    border-radius: var(--dsw-radius-md);
    background: var(--dsw-alias-state-warn-tertiary);
    color: var(--dsw-alias-label-primary);
    font-size: 13px;
    line-height: 20px;
  }
  .codex-sync-notice svg {
    flex: none;
    margin-top: 2px;
    color: var(--dsw-alias-state-warn-primary);
  }
`

function SessionLiveStatus({ useSession, t, visible }) {
  const live = useSession(state => visible ? state.live : undefined)
  const activityKind = useSession(state => state.agyProgress?.kind)
  if (activityKind === 'background' || activityKind === 'finishing') return <span role="status">{t('agy.' + activityKind)}</span>
  if (!visible) return null
  const { mode, activity } = describeLiveStatus(live)
  const labels = []
  if (mode) labels.push(t(`mode.${mode}`))
  if (activity) labels.push(t(`activity.${activity}`))
  return labels.length ? <span role="status">{labels.join(' · ')}</span> : null
}

// agy 不一定提供退避时长和重试上限。保留实际可用的字段，让长提示沿用输入区的换行布局。
function SessionNotice({ useSession, t, visible }) {
  const reconnecting = useSession(state => visible && state.live?.reconnecting)
  const progress = useSession(state => state.agyProgress)
  const { kind, attempt, reason, seconds } = progress ?? {}
  if (!reconnecting && !['retry', 'waiting', 'failure'].includes(kind)) return null
  const key = seconds != null ? 'delay' : attempt ? 'attempt' : kind
  const label = reconnecting ? t('reconnecting')
    : t('agy.' + key, { attempt, seconds, reason: reason && t('agy.' + reason) })
  return <div className="codex-sync-notice-wrap">
    <div className="codex-sync-notice" role="status">
      <IconWarningOutlineRegular aria-hidden="true" size={16} />
      <span>{label}</span>
    </div>
  </div>
}

/** 沿用 DSH 的侧栏状态和输入区插槽，重连提示随当前会话显示。 */
export function installLiveStatus(ctx, catalog, aggregate = false) {
  const inject = sessionId => ({ visible: Boolean(catalog) && (!aggregate || codexNativeSessionId(sessionId) !== undefined) })
  // ACP 独立页已自行注册目录未读与审批。
  if (catalog) ctx.inject(['uiSession', 'uiSession.sessionStatus'], scope => {
    scope.effect(() => installUnreadStatus(scope.uiSession.sessionStatus, catalog, aggregate))
    const publish = scope.uiSession.registerPendingInteraction(() => 0)
    scope.effect(() => publishPendingStatus(catalog, publish, aggregate))
  })
  ctx.effect(() => ctx.locale.register(locale, dictionaries))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  })
  ctx.slots.inject(header, () => ctx.slots.register(
    { name: header, id: 'codex-live-status', order: 10, locale, inject },
    SessionLiveStatus,
  ))
  ctx.slots.inject(dock, () => ctx.slots.register(
    { name: dock, id: 'codex-reconnect-notice', order: -100, locale, inject },
    SessionNotice,
  ))
}
