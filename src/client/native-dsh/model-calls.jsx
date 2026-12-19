import { CallDetails, efficiencyLabels } from './efficiency.jsx'
import { formatExactTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.modelCalls'
const labels = {
  zh: { ...efficiencyLabels.zh, reasoning: '推理 {count} tokens', serial: '串行', parallel: '并行', mixed: '部分并行' },
  en: { ...efficiencyLabels.en, reasoning: '{count} reasoning tokens', serial: 'Serial', parallel: 'Parallel', mixed: 'Partly parallel' },
}

function ModelCallHeader({ turnId, itemId, useProjection, label, t }) {
  const call = useProjection('codexModelCalls', turns => turns?.get(turnId)?.get(itemId))
  if (!call) return null
  const title = [label('callId', { number: call.number })]
  if (call.reasoningTokens != null) title.push(label('reasoning', { count: formatExactTokens(call.reasoningTokens, t) }))
  if (call.mode) title.push(label(call.mode))
  return <CallDetails call={call.detail} title={title.join(' · ')} label={label} t={t} useProjection={useProjection} />
}

/** 复用原生节点本身的折叠和定位。标题晚到时保持工具与正文的组件身份。 */
export function installModelCalls(ctx, ownsSession) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  // 工具节点的 t 属于 conversation。调用标题和明细中的数字分组由 chat 提供。
  const chat = ctx.locale.bind('chat')
  for (const key of ['tool-call', 'assistant-step']) {
    adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === key, (inject, Native) => ({
      inject,
      component(props) {
        const { node, groupPart, sessionId, useProjection } = props
        const turnId = node.location.turn?.start?.data.codexTurnId
        const root = node.data.root
        const itemId = root?.callId ?? node.data.finalNode?.messageId
        if (!turnId || !itemId || groupPart === 'reasoning' || !ownsSession(sessionId)) return <Native {...props} />
        return <>
          <ModelCallHeader {...{ turnId, itemId, useProjection, label }} t={chat} />
          <Native {...props} />
        </>
      },
    }))
  }
}
