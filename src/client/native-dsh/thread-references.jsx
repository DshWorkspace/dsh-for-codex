import { useSyncExternalStore } from 'react'
import { ReferenceChip, UserMessageBubble, IconPaperPlaneOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import webBlock from '@deepseek-ai/dsh-client-ui-primitives/src/client/WebBlock.module.css'
import { ToolRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx'
import css from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.module.css'
import { SavedPrompt } from '../../../forks/dsh-schedule-for-codex/client/DeliveryHistory.tsx'
import { threadReferencesIn } from '../../shared/thread-references.js'
import { acpWorkspaceIdentity } from '../native-acp/workspace-id.js'
import { firstLine } from '../native-chat/tool-cards.js'
import { CodexBrandMark } from './branding.jsx'
import { openCodexThread } from './catalog.js'
import { adaptSlot } from './slot-adapter.js'

const id = 'codex-thread-reference'
const slot = 'conversation.user.text.node'
const locale = 'codex.threadMessages'
const labels = {
  zh: {
    from: '由 Codex 从', received: '发来', 'delivery.expand': '显示更多', 'delivery.collapse': '收起',
    created: '已创建会话', sent: '已发送消息', createFailed: '创建会话失败', sendFailed: '发送消息失败',
    delivered: '已投递', failed: '调用失败', message: '消息正文', reason: '失败原因', unavailable: '目标会话已不可用。',
  },
  en: {
    from: 'Sent by Codex from', received: '', 'delivery.expand': 'Show more', 'delivery.collapse': 'Show less',
    created: 'Created session', sent: 'Sent message to', createFailed: 'Failed to create session', sendFailed: 'Failed to send message',
    delivered: 'Delivered', failed: 'Call failed', message: 'Message', reason: 'Reason', unavailable: 'Session unavailable.',
  },
}

function ThreadReference({ node, raw, interactive, open }) {
  const { threadId, title } = node.data
  return <ReferenceChip appearance="session" label={title} title={raw}
    onActivate={interactive ? () => open(threadId) : undefined} />
}

// 只订阅对端标题，避免目录活动和其他会话的流式更新重绘所有委派。
function useThreadTitle(list, sessionId, fallback) {
  const read = () => list.getSnapshot().byId[sessionId]?.displayTitle || fallback
  return useSyncExternalStore(list.subscribe, read, read)
}

function IncomingMessage({ data, list, displaySessionId, open, label }) {
  const threadId = data.source.senderSessionId
  const title = useThreadTitle(list, displaySessionId(threadId), threadId)
  return <div className={css.userRow} data-codex-delegation="received">
    <div className={css.referenceSummary}>
      {/* 品牌标志跟随来源说明的正文基线，链接内的图标由 ReferenceChip 自行对齐。 */}
      <CodexBrandMark className={webBlock.linkIcon} />{label('from')}{' '}
      <ReferenceChip appearance="session" label={title} title={threadId} onActivate={() => open(threadId)} />
      {' '}{label('received')}
    </div>
    <div className={css.userStack}>
      <UserMessageBubble data-message-bubble="" data-text-interaction-source="">
        <SavedPrompt prompt={data.content[0].text} t={label} />
      </UserMessageBubble>
    </div>
  </div>
}

function SentMessage({ block, toolName, useDisclosure, inspect, t, list, displaySessionId, open, label }) {
  const { created, threadId, failed, reason } = block.meta.codexDelegation
  const target = threadId?.replace(/^codex:/, '')
  const sessionId = target?.includes(':') ? target : target && displaySessionId(target)
  const title = useThreadTitle(list, sessionId, block.args.text('title') || target)
  const action = created ? (failed ? 'createFailed' : 'created') : (failed ? 'sendFailed' : 'sent')
  const item = {
    title: title || label(action),
    location: target ? { path: target } : undefined,
    badge: failed ? { label: label('failed'), tone: 'error' } : { label: label('delivered'), tone: 'success' },
    fields: [
      { label: label('message'), value: block.args.text('prompt') },
      ...(reason ? [{ label: label('reason'), value: reason }] : []),
    ],
  }
  // ToolRow 的摘要链接会隔离鼠标和键盘事件。只借用它的按钮，目标 ID 始终交给会话导航。
  return <ToolRow variant="others" toolName={toolName} icon={<IconPaperPlaneOutlineRegular size={14} />}
    title={label(action)} summary={title || ''} filePath={target} onOpenFile={open}
    state={failed ? 'error' : 'ok'} errorSummary={firstLine(reason) || undefined} details={{ items: [item] }}
    useDisclosure={useDisclosure} inspect={inspect} t={t} />
}

/** 原生引用和收发两端都按会话身份导航，目录暂未收录时由对应来源补读。 */
export function installThreadReferences(ctx, catalog, signal, displaySessionId = id => id, sources) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  async function open(threadId) {
    const navigation = ctx.get('uiWorkspace')
    try {
      if (!threadId.includes(':')) return await openCodexThread(catalog, navigation, threadId, signal, displaySessionId)
      // 编排回执中 ACP 目标带来源前缀，不能按 Codex ID 读取。
      const acp = acpWorkspaceIdentity(threadId)
      const source = acp && sources.find(source => source.id === acp.agentId)
      if (!source) throw new Error(label('unavailable'))
      await source.loadSession(acp.sessionId, signal)
      if (!signal.aborted) navigation.openSession(threadId)
    } catch (error) {
      if (!signal.aborted) ctx.contextMenus.notify(error.message, false)
    }
  }
  ctx.inject(['uiConversation', 'uiWorkspace', 'contextMenus', 'sessions'], scope => {
    scope.uiConversation.userText.register({
      id, order: 20,
      match(text, from) {
        const ref = threadReferencesIn(text).find(value => value.start >= from)
        if (ref) return { id, start: ref.start, end: ref.end, data: { threadId: ref.threadId, title: ref.title } }
      },
    })
    scope.slots.inject(slot, () => scope.slots.register({
      name: slot, key: id, priority: 100, inject: () => ({ open }),
    }, ThreadReference))

    // 保留原生通知和轮中来信的顺序与分组。子智能体和其他来源也会使用这两个插槽。
    for (const key of ['turn-trigger', 'context']) {
      adaptSlot(scope, 'conversation.chat.node', entry => entry.options.key === key, (inject, Native) => ({
        inject,
        component(props) {
          const { data } = props.node
          return data.source?.codexDelegation
            ? <IncomingMessage data={data} list={scope.sessions.list} {...{ displaySessionId, open, label }} />
            : <Native {...props} />
        },
      }), { optionalInject: true })
    }
  })
  return props => <SentMessage {...props} list={ctx.get('sessions').list} {...{ displaySessionId, open, label }} />
}
