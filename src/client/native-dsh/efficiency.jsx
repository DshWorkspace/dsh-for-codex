import { useMemo, useState } from 'react'
import { Button, DisclosureRow, IconInspectOutlineRegular, IconSparkleRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { formatCacheHitPercent, formatExactTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import group from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatGroupSeat.module.css'
import dialog from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css'
import dock from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.module.css'
import pill from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.module.css'
import { equivalentTokens, minimumRun, reasoningLimit, summarizeEfficiency } from '../native-chat/efficiency.js'

export const efficiencyLabels = {
  zh: {
    efficiency: '效率诊断', session: '会话效率诊断', turn: '本轮效率诊断', all: '全部模型调用', close: '关闭',
    cached: '缓存输入', fresh: '未缓存输入', write: '缓存写入', output: '输出', thought: '其中推理',
    equivalent: '等价消耗（估算）', share: '缓存消耗占比', delta: '上下文变化', requests: '工具请求', executed: '已识别的执行',
    polls: '空轮询', pollInput: '空轮询缓存输入', truncated: '工具输出截断', reads: '重复读取', single: '连续低推理单工具',
    series: '{runs} 段 · {calls} 次', measured: '有用量记录的调用', callId: '模型调用 #{number}', turnId: '第 {number} 轮',
    moreCalls: '显示更多调用', previousRead: '上次 #{number}', unknown: '未知',
    weights: '按缓存读取 × 0.05、其余输入 × 1、输出 × 5 折算，仅供估算。',
    note: '仅统计可识别的调用。连续 {length} 次及以上单工具且每次推理 ≤ {limit} Token，只作为调查线索。',
  },
  en: {
    efficiency: 'Efficiency', session: 'Session efficiency', turn: 'Turn efficiency', all: 'All model calls', close: 'Close',
    cached: 'Cached input', fresh: 'Uncached input', write: 'Cache writes', output: 'Output', thought: 'Of which reasoning',
    equivalent: 'Est. equivalent tokens', share: 'Cache cost share', delta: 'Context change', requests: 'Tool requests', executed: 'Observed executions',
    polls: 'Empty polls', pollInput: 'Cached input for polls', truncated: 'Truncated tool output', reads: 'Repeated reads', single: 'Low reasoning, one tool',
    series: '{runs} runs · {calls} calls', measured: 'Calls with usage', callId: 'Model call #{number}', turnId: 'Turn {number}',
    moreCalls: 'Show more calls', previousRead: 'Previous #{number}', unknown: 'Unknown',
    weights: 'Estimate only. Cache reads × 0.05, other input × 1, output × 5.',
    note: 'Detected calls only. Runs of {length}+ single-tool calls with ≤ {limit} reasoning tokens each are clues, not proof of waste.',
  },
}

function Usage({ usage, reasoningTokens, label, t }) {
  const count = value => formatExactTokens(value, t)
  const share = formatCacheHitPercent(usage.cacheReadTokens, Math.round(equivalentTokens(usage) * 20), 1)
  return <>
    <dt>{label('cached')}</dt><dd>{count(usage.cacheReadTokens)}</dd>
    <dt>{label('fresh')}</dt><dd>{count(usage.uncachedInputTokens)}</dd>
    {!!usage.cacheWriteTokens && <><dt>{label('write')}</dt><dd>{count(usage.cacheWriteTokens)}</dd></>}
    <dt>{label('output')}</dt><dd>{count(usage.outputTokens)}</dd>
    {reasoningTokens != null && <><dt>{label('thought')}</dt><dd>{count(reasoningTokens)}</dd></>}
    <dt>{label('equivalent')}</dt><dd title={label('weights')}>{count(Math.round(equivalentTokens(usage)))}</dd>
    {share != null && <><dt>{label('share')}</dt><dd>{share}%</dd></>}
  </>
}

/** 过程标题和诊断结果共用明细。折叠时不建立统计行或格式化 Token。 */
export function CallDetails({ call, title, label, t }) {
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<IconSparkleRegular />} title={title} open={open} expandable={!!call}
    expandOnRowClick onToggle={() => setOpen(!open)}>
    {open && call && <dl className={dialog.details}>
      {call.usage && <Usage usage={call.usage} reasoningTokens={call.reasoningTokens} label={label} t={t} />}
      {call.inputDelta != null && <><dt>{label('delta')}</dt>
        <dd>{call.inputDelta < 0 ? '−' : '+'}{formatExactTokens(Math.abs(call.inputDelta), t)}</dd></>}
      <dt>{label('requests')}</dt><dd>{call.tools?.length ?? 0}</dd>
      {call.tools && <><dt>{label('executed')}</dt><dd>{call.executions ?? label('unknown')}</dd></>}
      {call.emptyPoll && <><dt>{label('polls')}</dt><dd>1</dd></>}
      {call.truncated && <><dt>{label('truncated')}</dt><dd>1</dd></>}
      {call.repeatedReads?.map((read, i) => <Read key={i} {...read} label={label} />)}
    </dl>}
  </DisclosureRow>
}

function Read({ path, range, previous, previousRange, label }) {
  return <>
    <dt>{label('reads')}</dt>
    <dd className={dialog.route}>{path}{range && ' L' + range}
      <br />{label('previousRead', { number: previous + 1 })}{previousRange && ' L' + previousRange}</dd>
  </>
}

const batchSize = 10

function CallGroup({ title, rows, session, label, t }) {
  const [limit, setLimit] = useState(0)
  return <DisclosureRow icon={<IconInspectOutlineRegular />} title={title} expandable={!!rows.length}
    open={limit > 0} expandOnRowClick onToggle={() => setLimit(limit ? 0 : batchSize)}>
    {limit > 0 && rows.slice(0, limit).map(({ turn, call }) => {
      const prefix = session ? label('turnId', { number: turn }) + ' · ' : ''
      return <CallDetails key={turn + '/' + call.index} call={call} t={t} label={label}
        title={prefix + label('callId', { number: call.index + 1 })} />
    })}
    {limit > 0 && limit < rows.length && <Button size="sm" variant="ghost" onClick={() => setLimit(limit + batchSize)}>
      {label('moreCalls')}
    </Button>}
  </DisclosureRow>
}

function EfficiencyReport({ turnId, useProjection, label, t }) {
  const calls = useProjection('codexCallDetails', turns => turnId ? turns.get(turnId) : turns)
  const report = useMemo(() => summarizeEfficiency(turnId ? [calls ?? []] : calls.values()), [calls, turnId])
  const { totals, measured, pollInput, runs, all } = report
  return <>
    <dl className={dialog.details}>
      <dt>{label('all')}</dt><dd>{all.length}</dd>
      {measured !== all.length && <><dt>{label('measured')}</dt><dd>{measured}/{all.length}</dd></>}
      {!!measured && <Usage usage={totals} label={label} t={t} />}
      <dt>{label('pollInput')}</dt><dd>{pollInput == null ? label('unknown') : formatExactTokens(pollInput, t)}</dd>
    </dl>
    <p>{label('weights')}</p>
    {['polls', 'truncated', 'reads', 'single', 'all'].map(key => {
      const rows = report[key]
      const count = key === 'single' ? label('series', { runs, calls: rows.length }) : rows.length
      return <CallGroup key={key} title={label(key) + ' · ' + count} rows={rows} session={!turnId} label={label} t={t} />
    })}
    <p>{label('note', { length: minimumRun, limit: reasoningLimit })}</p>
  </>
}

/** 轮尾可能位于视口顶部，长列表用原生对话框和可滚动的过程区。关闭时只订阅有无记录。 */
export function Efficiency({ turnId, useProjection, label, t }) {
  const available = useProjection('codexCallDetails', turns => turnId ? turns?.has(turnId) : !!turns?.size)
  const [open, setOpen] = useState(false)
  if (!available) return null
  const title = label(turnId ? 'turn' : 'session')
  return <span className={turnId ? pill.root : dock.anchor}>
    <button type="button" className={turnId ? pill.trigger : dock.pill} aria-label={title}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <IconInspectOutlineRegular />
      <span className={turnId ? pill.label : dock.label}>{label('efficiency')}</span>
    </button>
    {open && <Modal open onClose={() => setOpen(false)} title={title} closeLabel={label('close')}>
      <div className={group.body}><EfficiencyReport {...{ turnId, useProjection, label, t }} /></div>
    </Modal>}
  </span>
}
