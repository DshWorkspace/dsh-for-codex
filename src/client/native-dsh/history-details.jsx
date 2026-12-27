import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { cloneElement, memo, useEffect, useRef } from 'react'
import { adaptChildren } from './element-tree.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.history.details'
const tail = 'conversation.chat.turnTail'
const flow = 'conversation.chat.flow'
const labels = {
  zh: { loading: '正在加载本轮详情…', error: '无法加载本轮详情。', retry: '重试加载本轮详情', compacted: '上下文已压缩，整轮用时 ' },
  en: { loading: 'Loading turn details…', error: 'Could not load turn details.', retry: 'Retry loading turn details', compacted: 'Context compacted · Turn time ' },
}
const rowStyle = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }
const statusStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 'var(--dsh-content-font-size-secondary, 13px)' }

function HistoryDetails({ turnId, historySession, useProjection, t }) {
  const details = useProjection('historyDetails', state => state?.[turnId])
  if (!turnId || !details || !historySession?.loadHistoryDetails) return null
  const { loading, error } = details

  async function load() {
    if (loading) return
    try { await historySession.loadHistoryDetails(turnId) }
    catch { /* 会话投影负责呈现当前轮次仍有效的读取错误。 */ }
  }

  return <div data-codex-history-details="" style={rowStyle}>
    {error && <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={load}>{t('retry')}</Button>}
    <span role="status" style={statusStyle}>{t(error ? 'error' : 'loading')}</span>
  </div>
}

function openTurnId({ timeline }) {
  const turn = timeline.turns.get(timeline.turnOrder.at(-1))
  return turn?.status === 'open' ? turn.start?.data.codexTurnId : undefined
}

// DSH 的折叠状态由过程行自己持有。只在它仍有原生标题和内容容器时裁剪首次挂载的成员。
const HistoryProcess = memo(function HistoryProcess({ render, ...props }) {
  // DSH 将没有工具的过程统称为分析。独立压缩直接显示原生 compact 行，避免再折叠一层。
  const compactOnly = props.useChatGroup(props.groupKey, group =>
    group?.members.length === 1 && props.nodeStore.get(group.members[0].key)?.kind === 'compaction')
  const group = render(compactOnly ? {
    ...props, usePresentation: select => props.usePresentation(policy => select({ ...policy, stepGrouping: 'none' })),
  } : props)
  const root = group?.props
  const [header, body] = Array.isArray(root?.children) ? root.children : []
  const open = header?.props?.children?.props?.open
  const expanded = open || root?.['data-group-expanded-mode']
  const shown = useRef(false)
  useEffect(() => {
    // 展开过的行保留原生局部状态和收起动画，也继续支持浏览器页面查找。
    if (expanded) shown.current = true
  }, [expanded])
  if (shown.current || open !== false || expanded || !Object.hasOwn(root, 'data-step-process')
    || root.children.length !== 2 || !Object.hasOwn(body?.props ?? {}, 'data-step-process-body')) return group
  const content = adaptChildren(body, element => {
    const { members } = element.props
    if (!Array.isArray(members)) return element
    const visible = members.filter(member => {
      const node = props.nodeStore.get(member.key)
      const tool = node?.kind === 'tool-call' && node.data.root
      // 问答的历史定位和可见回执依赖工具行锚点，始终保留。运行中的轮次也不裁剪。
      return !tool || tool.kind !== 'tool-result' || tool.meta?.codexQuestionReply || node.location.turn?.status !== 'closed'
    })
    return visible.length === members.length ? element : cloneElement(element, { members: visible })
  })
  return content === body ? group : cloneElement(group, {}, header, content)
})

/** 沿用 DSH 的 memo 聊天流与分组，其他来源和未识别的插槽实现原样渲染。 */
const HistoryFlow = memo(function HistoryFlow({ render, ...props }) {
  return adaptChildren(render(props), element => {
    // 补齐早期消息会重排 DSH 步号。只让 React 按原生消息复用已落定的回复，
    // nodeKey 仍指向当前步骤，避免重挂正文时丢失链接焦点和右键菜单。
    const { nodeKey, nodeStore, groupPart } = element.props
    const node = nodeKey && nodeStore?.get(nodeKey)
    if (node?.kind === 'assistant-step') {
      const turnId = node.location.turn?.start?.data.codexTurnId
      const messageId = node.data.finalNode?.messageId
      if (turnId && messageId) return cloneElement(element, { key: JSON.stringify(['codex', turnId, messageId, groupPart]) })
    }
    const group = element.type?.type
    if (typeof group !== 'function' || !element.props.groupKey || !nodeStore) return element
    return <HistoryProcess key={element.key} render={group} {...element.props} />
  })
})

/** 在摘要所属的轮次显示补读状态和失败重试。会话负责合并原生条目和取消失效的读取。 */
export function installHistoryDetails(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  ctx.inject(['sessions'], scope => {
    const t = scope.locale.bind(locale)
    // 轮次也可能包含工具和最终回复。保留原生计时、折叠交互和失败状态，只标注确认完成的压缩。
    adaptSlot(scope, 'conversation.chat.node', entry => entry.options.key === 'turn-process', (inject, Native) => ({
      inject,
      component(props) {
        if (!props.node.location.turn?.end?.data.codexCompacted) return <Native {...props} />
        function processText(key, values) {
          if (key === 'message.turnProcess.took') return t('compacted')
          if (key === 'message.turnProcess.worked') return props.t('message.compaction')
          return props.t(key, values)
        }
        return <Native {...props} t={processText} />
      },
    }), { optionalInject: true })
    const injectSession = sessionId => ({ historySession: scope.sessions.binding(sessionId)?.session })
    scope.slots.inject(tail, () => scope.slots.register({ name: tail, id: 'codex-history-details', locale, inject: injectSession },
      ({ turn, ...props }) => <HistoryDetails {...props} turnId={turn.start?.data.codexTurnId} />))

    // 原生轮次尾部在 turn/end 才出现。进行中的摘要借用聊天流尾部，结束后由原生插槽接管。
    adaptSlot(scope, flow, () => true, (inject, Native) => ({
      inject: (sessionId, ...args) => ({ ...inject(sessionId, ...args), ...injectSession(sessionId) }),
      component({ historySession, ...props }) {
        const turnId = props.useChat(openTurnId)
        return <>
          {historySession?.loadHistoryDetails && typeof Native.type === 'function'
            ? <HistoryFlow render={Native.type} {...props} />
            : <Native {...props} />}
          {turnId && <HistoryDetails turnId={turnId} historySession={historySession} useProjection={props.useProjection} t={t} />}
        </>
      },
    }))
  })
}
