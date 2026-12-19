import { IconAgentsOutlineRegular, IconSparkleRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ToolRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolRow.tsx'
import { readCallLine, readCardModel } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/read-card-model.ts'
import { toolRowModel } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/tool-call-model.ts'
import { GenericToolCard } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx'
import { readFamilyRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/read-family-row.tsx'
import { adaptSlot } from '../native-dsh/slot-adapter.js'

const slot = 'tool.call.toolview'
const locale = 'acp.antigravityTools'
const labels = {
  zh: { parent: '主代理', running: '运行中', lines: '{range} 行' },
  en: { parent: 'Parent agent', running: 'Running', lines: 'Lines {range}' },
}

function firstLine(text) {
  return typeof text === 'string' ? text.trim().split(/\r?\n/, 1)[0] : ''
}

// 只提升明确描述对象的参数，不能把任意字符串（例如令牌）当作折叠摘要。
function mcpSummary(args) {
  const tool = firstLine(args.text('ToolName'))
  const server = firstLine(args.text('ServerName'))
  if (!tool || !server) return
  const input = args.value('Arguments')
  for (const key of ['uri', 'query', 'exactName', 'text', 'url', 'path', 'file_path', 'pattern', 'name']) {
    const target = firstLine(input?.[key])
    if (target) return tool + ' · ' + target
  }
  if (Array.isArray(input?.extensions)) {
    const extensions = input.extensions.map(firstLine).filter(Boolean)
    if (extensions.length) return tool + ' · ' + extensions.join(', ')
  }
  return tool + ' · ' + server
}

// DSH 的通用摘要取第一个字符串。只替换这一行，不往原始参数里拼入展示字段。
function summaryRow(props, summary, Icon) {
  const { toolName, block, cwd, home, t, useDisclosure, inspect } = props
  const model = toolRowModel(toolName, block, cwd, home)
  return <ToolRow {...model} toolName={toolName} title={t(model.titleKey)} summary={summary}
    icon={<Icon size={14} />} t={t} useDisclosure={useDisclosure} inspect={inspect} />
}

function McpRow(props) {
  const agy = props.useSession(state => state.acpCapabilities?.antigravity)
  const summary = agy && mcpSummary(props.block.args)
  return summary ? summaryRow(props, summary, IconSparkleRegular) : <GenericToolCard {...props} />
}

function ReadRange({ label, ...props }) {
  const { getTriggerProps } = props.useContextMenu()
  const { block, cwd, home } = props
  return readFamilyRow(props, { read: readCardModel(block, cwd, home), filePathLine: readCallLine(block),
    summarySuffix: label('lines', { range: block.meta.agyReadRange }) }, getTriggerProps)
}

/** agy 与其他来源共用 DSH 插槽。只对已核实的调用使用本会话的名称和回执。 */
export function installAntigravityToolRows(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const label = ctx.locale.bind(locale)
  ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key: 'call_mcp_tool', locale: 'conversation' }, McpRow))
  adaptSlot(ctx, slot, entry => entry.options.key === 'read', (inject, Native) => ({
    inject,
    component(props) {
      return props.block.meta?.agyReadRange ? <ReadRange {...props} label={label} /> : <Native {...props} />
    },
  }))
  for (const key of ['job_output', 'job_kill', 'send_message']) {
    adaptSlot(ctx, slot, entry => entry.options.key === key, (inject, Native) => ({
      inject,
      component(props) {
        const { block } = props
        const message = key === 'send_message'
        const id = block.args.text(message ? 'target' : 'job_id')
        const names = props.useSession(state => state.acpCapabilities?.antigravity && state.agyToolLabels)
        if (!id || !names || block.isError) return <Native {...props} />
        const target = message && names.parentId === id ? label('parent') : firstLine(names.jobs[id])
        if (!target) return <Native {...props} />
        const detail = message ? firstLine(block.args.text('message')) : block.meta?.agyTaskRunning && label('running')
        return summaryRow(props, [target, detail].filter(Boolean).join(' · '), message ? IconAgentsOutlineRegular : IconTerminalOutlineRegular)
      },
    }), { optionalInject: true })
  }
}
