import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { IconGlobeOutlineRegular, IconSparkleRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ToolRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx'
import { toolRowModel, toolTitleKey } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/tool-call-model.ts'
import { firstLine, toolSummary } from '../native-chat/tool-cards.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.mediaTools'
const labels = {
  zh: { audio: '生成音频', video: '查看视频' },
  en: { audio: 'Generate audio', video: 'View video' },
}

function videoTime(seconds) {
  const ms = Math.round(seconds * 1000)
  const parts = [Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
  if (ms >= 3600000) parts.unshift(Math.floor(ms / 3600000))
  const clock = parts.map(value => String(value).padStart(2, '0')).join(':')
  return ms % 1000 ? clock + '.' + String(ms % 1000).padStart(3, '0').replace(/0+$/, '') : clock
}

// 运行中的 DSH 工具还没有结果元数据，两个阶段都从原始参数读取请求范围。
function mediaSummary({ name, args }, label, chat) {
  if (name === 'codex_apps.sound.generate_audio') {
    const seconds = args.value('seconds')
    if (Number.isFinite(seconds)) return { title: label('audio'), summary: seconds + ' ' + chat('duration.secondUnit') }
  }
  if (name !== 'codex_apps.video_understanding.video_view') return
  const start = args.value('start')
  const end = args.value('end')
  const fps = args.value('fps')
  const parts = []
  if (Number.isFinite(start) || Number.isFinite(end)) {
    parts.push([start, end].map(value => Number.isFinite(value) ? videoTime(value) : '…').join('–'))
  }
  // 长视频采样率可能远小于 1，保留有效数字以免低帧率被舍入成零。
  if (Number.isFinite(fps)) parts.push(Number(fps.toPrecision(4)) + ' fps')
  if (parts.length) return { title: label('video'), summary: parts.join(' · ') }
}

// DSH 默认从首个字符串或输出首行取摘要。只替换折叠内容，原参数和完整结果仍可检查。
export function summaryRow(props, summary, Icon = IconSparkleRegular, title) {
  const { toolName, block, cwd, home, t, useDisclosure, inspect } = props
  const model = toolRowModel(toolName, block, cwd, home)
  return <ToolRow {...model} toolName={toolName} title={title ?? t(model.titleKey)} summary={summary}
    errorSummary={block.meta?.codexToolError ?? model.errorSummary}
    icon={<Icon size={14} />} t={t} useDisclosure={useDisclosure} inspect={inspect} />
}

/** 独立页和聚合页共用同一行。只改根调用的摘要，子调用沿用原插槽。 */
export function installToolRows(ctx, ownsSession, renderDelegation, ownsCodex) {
  if (ownsCodex) ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  const chat = ctx.locale.bind('chat')
  adaptSlot(ctx, 'conversation.chat.node', entry => entry.options.key === 'tool-call', (inject, Native) => ({
    inject,
    component(props) {
      const { node, sessionId, renderSlot, t } = props
      const root = node.data.root
      if (!root || !ownsSession(sessionId)) return <Native {...props} />
      const delegation = root.meta?.codexDelegation && renderDelegation
      const media = !root.isError && ownsCodex?.(sessionId) && mediaSummary(root, label, chat)
      const summary = root.isError ? root.meta?.codexToolError : media?.summary ?? root.meta?.toolSummary
      // 启动事件携带插件序列化的完整参数。只替换通用回退行，已注册的专用视图仍优先。
      const liveTitle = !summary && root.phase === 'start' && toolTitleKey(root.name) === 'tool.title.generic'
        && root.args.has('title')
      // DSH 把截断搜索的正文当成完整结果的定位提示。Grok 的正文是卡片中已有的路径，
      // 仅在渲染卡片时省去重复的页脚，检查器和 Markdown 导出仍读取原始事件。
      const paths = root.meta?.shape === 'paths' && root.meta.truncated
      if (!summary && !paths && !delegation && !liveTitle) return <Native {...props} />
      function render(slot, owner, ...options) {
        if (slot !== 'tool.call.toolview' || owner.block !== root) return renderSlot(slot, owner, ...options)
        if (delegation) return delegation({ ...owner, t })
        if (paths) return renderSlot(slot, { ...owner, block: { ...root, content: [] } }, ...options)
        if (liveTitle) {
          const fallback = summaryRow({ ...owner, t }, toolSummary(root.name, JSON.parse(root.argsRaw)))
          return renderSlot(slot, owner, { ...options[0], fallback })
        }
        return summaryRow({ ...owner, t }, summary, IconSparkleRegular, media?.title)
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
      return summaryRow(props, pattern + ' · ' + url, IconGlobeOutlineRegular, props.t('tool.title.webSearch'))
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
