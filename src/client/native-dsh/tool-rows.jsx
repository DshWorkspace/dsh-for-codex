import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { IconGlobeOutlineRegular, IconSparkleRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ToolRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx'
import { toolRowModel } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/tool-call-model.ts'
import { firstLine } from '../native-chat/tool-cards.js'
import { adaptSlot } from './slot-adapter.js'

// DSH 默认从首个字符串或输出首行取摘要。只替换折叠内容，原参数和完整结果仍可检查。
export function summaryRow(props, summary, Icon = IconSparkleRegular, titleKey) {
  const { toolName, block, cwd, home, t, useDisclosure, inspect } = props
  const model = toolRowModel(toolName, block, cwd, home)
  return <ToolRow {...model} toolName={toolName} title={t(titleKey ?? model.titleKey)} summary={summary}
    errorSummary={block.meta?.codexToolError ?? model.errorSummary}
    icon={<Icon size={14} />} t={t} useDisclosure={useDisclosure} inspect={inspect} />
}

/** 独立页和聚合页共用同一行。只改已标明摘要的根调用，子调用沿用原插槽。 */
export function installToolRows(ctx, ownsSession, renderDelegation) {
  const chat = ctx.locale.bind('chat')
  adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === 'tool-call', (inject, Native) => ({
    inject,
    component(props) {
      const { node, sessionId, renderSlot, t } = props
      const root = node.data.root
      const delegation = root?.meta?.codexDelegation && renderDelegation
      const summary = root?.isError ? root.meta?.codexToolError : root?.meta?.toolSummary
      // DSH 把截断搜索的正文当成完整结果的定位提示。Grok 的正文是卡片中已有的路径，
      // 仅在渲染卡片时省去重复的页脚，检查器和 Markdown 导出仍读取原始事件。
      const paths = root?.meta?.shape === 'paths' && root.meta.truncated
      if ((!summary && !paths && !delegation) || !ownsSession(sessionId)) return <Native {...props} />
      function render(slot, owner, ...options) {
        if (slot !== 'tool.call.toolview' || owner.block !== root) return renderSlot(slot, owner, ...options)
        if (delegation) return delegation({ ...owner, t })
        if (paths) return renderSlot(slot, { ...owner, block: { ...root, content: [] } }, ...options)
        return summaryRow({ ...owner, t }, summary)
      }
      return <Native {...props} renderSlot={render} />
    },
  }))

  // DSH 的 WebRow 只取一个摘要字段，展开也省略输入。页内查找需要同时保留查找词和目标页。
  adaptSlot(ctx, 'tool.call.toolview', entry => entry.options.key === 'web_search', (inject, Native) => ({
    inject,
    component(props) {
      const { args } = props.block
      const pattern = firstLine(args.text('pattern'))
      const url = firstLine(args.text('url'))
      if (!pattern || !url || !ownsSession(props.sessionId)) return <Native {...props} />
      return summaryRow(props, pattern + ' · ' + url, IconGlobeOutlineRegular, 'tool.title.webSearch')
    },
  }), { optionalInject: true })

  // Bash 插槽没有 inject。只给原生标题补充耗时，不修改命令参数、终端卡或退出码。
  adaptSlot(ctx, 'tool.call.toolview', entry => entry.options.key === 'bash', (inject, Native) => ({
    inject,
    component(props) {
      const ms = props.block.meta?.codexDurationMs
      if (ms == null || !ownsSession(props.sessionId)) return <Native {...props} />
      const duration = ms < 1000 ? chat('duration.milliseconds', { milliseconds: ms }) : formatDuration(ms, chat)
      const t = (key, values) => key === 'tool.title.bash' ? props.t(key) + ' · ' + duration : props.t(key, values)
      return <Native {...props} t={t} />
    },
  }), { optionalInject: true })
}
