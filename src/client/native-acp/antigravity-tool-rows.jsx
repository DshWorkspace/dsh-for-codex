import { firstLine, toolSummary } from '../native-chat/tool-cards.js'
import { IconAgentsOutlineRegular, IconSparkleRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { summaryRow } from '../native-dsh/tool-rows.jsx'
import { readCallLine, readCardModel } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/read-card-model.ts'
import { GenericToolCard } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx'
import { readFamilyRow } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/read-family-row.tsx'
import { adaptSlot } from '../native-dsh/slot-adapter.js'

const slot = 'tool.call.toolview'
const locale = 'acp.antigravityTools'
const labels = {
  zh: { parent: '主代理', running: '运行中', lines: '{range} 行' },
  en: { parent: 'Parent agent', running: 'Running', lines: 'Lines {range}' },
}

function McpRow(props) {
  const agy = props.useSession(state => state.acpCapabilities?.antigravity)
  const { args } = props.block
  const tool = firstLine(args.text('ToolName'))
  const server = firstLine(args.text('ServerName'))
  const summary = agy && tool && server && toolSummary(tool, args.value('Arguments'), server)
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
