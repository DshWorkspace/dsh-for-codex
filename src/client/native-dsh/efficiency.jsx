import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button, DisclosureRow, IconChevronLeftOutlineMedium, IconChevronRightOutlineRegular,
  IconInfoOutlineRegular, IconInspectOutlineRegular, IconSparkleRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useStatDialog } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.ts'
import { formatCacheHitPercent, formatExactTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts'
import { billedInputTokens } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { formatMs } from '@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-format.ts'
import link from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/components/ToolDetails.module.css'
import dialog from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css'
import dock from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.module.css'
import pill from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.module.css'
import { equivalentTokens, minimumRun, reasoningLimit, summarizeEfficiency } from '../native-chat/efficiency.js'
import { formatWeekly, weeklyCall, weeklyTotal } from '../native-chat/weekly-usage.js'
import { compactionChange, phaseTimes } from './stats.js'

export const efficiencyLabels = {
  zh: {
    efficiency: '效率诊断', session: '会话效率诊断', turn: '本轮效率诊断', all: '全部模型调用', callCount: '{count} 次调用', back: '返回摘要', help: '统计说明',
    cached: '缓存输入', fresh: '未缓存输入', write: '缓存写入', output: '输出', thought: '其中推理',
    model: '模型', turnModel: '轮次模型', effort: '思考强度', reasoningTime: '推理用时', replyTime: '回复用时', content: '回复正文 Token',
    compaction: '上下文压缩', sizeChange: '压缩前后 Token', compactInput: '压缩请求输入',
    environment: '本轮详情', trigger: '启动来源', agentPath: '发起智能体', cwd: '工作目录', mode: '协作模式',
    workMode: '工作模式', permissionMode: '权限模式',
    'trigger.schedule': '自动化任务',
    sandbox: '沙箱', profileId: '权限配置', approvalPolicy: '审批策略', approvalsReviewer: '审批者',
    'trigger.user': '用户', 'trigger.queue': '队列', 'trigger.goal': '目标', 'trigger.exec': 'Exec', 'trigger.daemon_recovery': '后台恢复',
    equivalent: '等价消耗（估算）', share: '缓存消耗占比', delta: '上下文变化', requests: '工具请求', executed: '已识别的工具执行',
    weekly: '周额度', weeklyValue: '周额度 {value}', weeklyHelp: '按同账号、同套餐的本机记录估算占整周额度的比例。其他设备和 ChatGPT 用量会影响精度。',
    weeklyUsage: '周额度消耗', usageIncomplete: '统计不完整', ownCalls: '当前 Agent · {count} 次调用',
    forkWeekly: '周额度（本分支新增）', forkWeeklyValue: '周额度（本分支新增）{value}',
    polls: '空轮询', pollInput: '空轮询缓存输入', truncated: '工具输出截断', reads: '重复读取', single: '连续低推理单工具',
    series: '{runs} 段 · {calls} 次', measured: '有用量记录的调用', callId: '模型调用 #{number}', turnId: '第 {number} 轮',
    previousPage: '上一页', nextPage: '下一页', backToList: '返回调用列表', previousRead: '上次 #{number}', unknown: '未知',
    weights: '按缓存读取 × 0.05、其余输入 × 1、输出 × 5 折算，仅供估算。',
    note: '连续至少 {length} 次只执行一个工具且每次推理 ≤ {limit} Token，仅作为调查线索，不代表浪费。',
  },
  en: {
    efficiency: 'Efficiency', session: 'Session efficiency', turn: 'Turn efficiency', all: 'All model calls', callCount: '{count} calls', back: 'Back to summary', help: 'About these figures',
    cached: 'Cached input', fresh: 'Uncached input', write: 'Cache writes', output: 'Output', thought: 'Of which reasoning',
    model: 'Model', turnModel: 'Turn model', effort: 'Reasoning effort', reasoningTime: 'Reasoning time', replyTime: 'Reply time', content: 'Reply text tokens',
    compaction: 'Context compaction', sizeChange: 'Tokens before and after', compactInput: 'Compaction input',
    environment: 'Turn details', trigger: 'Started by', agentPath: 'Initiating agent', cwd: 'Working directory', mode: 'Collaboration mode',
    workMode: 'Work mode', permissionMode: 'Permission mode',
    'trigger.schedule': 'Scheduled task',
    sandbox: 'Sandbox', profileId: 'Permission profile', approvalPolicy: 'Approval policy', approvalsReviewer: 'Reviewer',
    'trigger.user': 'User', 'trigger.queue': 'Queue', 'trigger.goal': 'Goal', 'trigger.exec': 'Exec', 'trigger.daemon_recovery': 'Daemon recovery',
    equivalent: 'Est. equivalent tokens', share: 'Cache cost share', delta: 'Context change', requests: 'Tool requests', executed: 'Observed executions',
    weekly: 'Weekly quota', weeklyValue: 'Weekly quota {value}', weeklyHelp: 'Estimated share of the weekly allowance based on local records for the same account and plan. Other devices and ChatGPT usage can affect accuracy.',
    weeklyUsage: 'Weekly quota used', usageIncomplete: 'Incomplete usage', ownCalls: 'Current agent · {count} calls',
    forkWeekly: 'Weekly quota (this fork only)', forkWeeklyValue: 'Weekly quota (this fork only) {value}',
    polls: 'Empty polls', pollInput: 'Cached input for polls', truncated: 'Truncated tool output', reads: 'Repeated reads', single: 'Low reasoning, one tool',
    series: '{runs} runs · {calls} calls', measured: 'Calls with usage', callId: 'Model call #{number}', turnId: 'Turn {number}',
    previousPage: 'Previous page', nextPage: 'Next page', backToList: 'Back to calls', previousRead: 'Previous #{number}', unknown: 'Unknown',
    weights: 'Estimate only. Cache reads × 0.05, other input × 1, output × 5.',
    note: 'Detected calls only. Runs of {length}+ single-tool calls with ≤ {limit} reasoning tokens each are clues, not proof of waste.',
  },
}

export function Usage({ usage, reasoningTokens, weekly, forkOnly, label, t }) {
  const count = value => formatExactTokens(value, t)
  const share = formatCacheHitPercent(usage.cacheReadTokens, Math.round(equivalentTokens(usage) * 20), 1)
  return <>
    <dt>{label('cached')}</dt><dd>{count(usage.cacheReadTokens)}</dd>
    <dt>{label('fresh')}</dt><dd>{count(usage.uncachedInputTokens)}</dd>
    {!!usage.cacheWriteTokens && <><dt>{label('write')}</dt><dd>{count(usage.cacheWriteTokens)}</dd></>}
    <dt>{label('output')}</dt><dd>{count(usage.outputTokens)}</dd>
    {reasoningTokens != null && <><dt>{label('thought')}</dt><dd>{count(reasoningTokens)}</dd></>}
    <dt>{label('equivalent')}</dt><dd title={label('weights')}>{count(Math.round(equivalentTokens(usage)))}</dd>
    {weekly != null && <><dt>{label(forkOnly ? 'forkWeekly' : 'weeklyUsage')}</dt><dd title={label('weeklyHelp')}>{formatWeekly(weekly)}</dd></>}
    {share != null && <><dt>{label('share')}</dt><dd>{share}%</dd></>}
  </>
}

function CallUsage({ call, label, t, useProjection }) {
  const weekly = useProjection('codexStats', stats => weeklyCall(call, stats?.weeklyRates))
  const times = phaseTimes([call])
  const change = call.compaction && compactionChange(call.compaction)
  return <dl className={dialog.details}>
    {(call.model || call.turnModel) && <><dt>{label(call.model ? 'model' : 'turnModel')}</dt>
      <dd className={dialog.route}>{call.model || call.turnModel}</dd></>}
    {call.effort && <><dt>{label('effort')}</dt><dd>{call.effort}</dd></>}
    {times?.reasoning != null && <><dt>{label('reasoningTime')}</dt><dd>{formatMs(times.reasoning)}</dd></>}
    {times?.reply != null && <><dt>{label('replyTime')}</dt><dd>{formatMs(times.reply)}</dd></>}
    {call.contentTokens != null && <><dt>{label('content')}</dt><dd>{formatExactTokens(call.contentTokens, t)}</dd></>}
    {change && <><dt>{label('sizeChange')}</dt><dd>{change}</dd></>}
    {call.compaction && call.usage && <><dt>{label('compactInput')}</dt>
      <dd>{formatExactTokens(billedInputTokens({ cacheWriteTokens: 0, ...call.usage }), t)}</dd></>}
    {call.usage && <Usage usage={call.usage} reasoningTokens={call.reasoningTokens} weekly={weekly} label={label} t={t} />}
    {call.inputDelta != null && <><dt>{label('delta')}</dt>
      <dd>{call.inputDelta < 0 ? '−' : '+'}{formatExactTokens(Math.abs(call.inputDelta), t)}</dd></>}
    <dt>{label('requests')}</dt><dd>{call.tools?.length ?? 0}</dd>
    {call.tools && <><dt>{label('executed')}</dt><dd>{call.executions ?? label('unknown')}</dd></>}
    {call.emptyPoll && <><dt>{label('polls')}</dt><dd>1</dd></>}
    {call.truncated && <><dt>{label('truncated')}</dt><dd>1</dd></>}
    {call.repeatedReads?.map((read, i) => <Read key={i} {...read} label={label} />)}
  </dl>
}

function Read({ path, range, previous, previousRange, label }) {
  return <>
    <dt>{label('reads')}</dt>
    <dd className={dialog.route}>{path}{range && ' L' + range}
      <br />{label('previousRead', { number: previous + 1 })}{previousRange && ' L' + previousRange}</dd>
  </>
}

// 滚动容器中的 CSS 锚点会在浏览器选择翻转方向之后才扣除滚动量。
// 沿用 DSH Menu 的视口锚点，位置取自触发器，翻转、限高和边距仍由 stat-dialog 决定。
function StatAnchor({ rootRef, anchorName }) {
  const point = useRef(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    const place = () => {
      const { left, top, height } = root.getBoundingClientRect()
      Object.assign(point.current.style, { left: left + 'px', top: top + 'px', height: height + 'px' })
    }
    const onScroll = event => { if (event.target.contains(root)) place() }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(root)
    window.addEventListener('resize', place)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [rootRef])
  return <span aria-hidden ref={point} style={{ position: 'fixed', width: 0, anchorName }} />
}

// 和会话统计、Token 用量共用原生定位、关闭行为及卡片布局。只在打开后挂载内容。
export function EfficiencyPill({ turn, title, text, icon, children, stat }) {
  const { open, setOpen, rootRef, panelRef, anchorName } = useStatDialog()
  return <span ref={rootRef} className={turn ? pill.root : dock.anchor} data-composer-stat={stat}>
    <Tooltip label={title} side="top" portal delayMs={200} onlyWhenClipped disabled={open}>
      <button type="button" className={turn ? pill.trigger : dock.pill} aria-label={title}
        aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        {icon}
        <span className={turn ? pill.label : dock.label}>{text}</span>
      </button>
    </Tooltip>
    {open && createPortal(<>
      <StatAnchor rootRef={rootRef} anchorName={anchorName} />
      <div ref={panelRef} className={dialog.panel} role="dialog" aria-label={title} style={{ positionAnchor: anchorName }}>
        {children}
      </div>
    </>, document.body)}
  </span>
}

const textButton = link.path + ' ' + dialog.titleLabel

export function Heading({ icon, title, help, label, children }) {
  return <>
    <div className={dialog.title}>
      <span className={dialog.titleLabel}>
        {icon}{title}
        {help && <Tooltip label={help} side="top" portal openOnClick>
          <button type="button" className={textButton} aria-label={label('help')}><IconInfoOutlineRegular /></button>
        </Tooltip>}
      </span>
      {children && <span className={dialog.titleValue}>{children}</span>}
    </div>
    <div className={dialog.titleRule} aria-hidden />
  </>
}

/** 过程区保留调用标题，查看明细不改变消息高度。 */
export function CallDetails({ call, title, label, t, useProjection }) {
  const icon = <IconSparkleRegular />
  if (!call) return <DisclosureRow icon={icon} title={title} open={false} expandable={false} />
  return <EfficiencyPill title={title} text={title} icon={icon}>
    <Heading icon={icon} title={label('callId', { number: call.index + 1 })} help={label('weights') + '\n' + label('weeklyHelp')} label={label} />
    <CallUsage {...{ call, label, t, useProjection }} />
  </EfficiencyPill>
}

const batchSize = 10

/** 摘要、分类和单次调用共用一张卡。按页取当前记录，补发或回退后不显示旧调用的值。 */
function CallGroup({ group, rows, back, session, label, t, useProjection }) {
  const rates = useProjection('codexStats', stats => stats?.weeklyRates)
  const name = ({ turn, call }) => (session ? label('turnId', { number: turn }) + ' · ' : '')
    + label('callId', { number: call.index + 1 }) + (call.compaction ? ' · ' + label('compaction') : '')
  const metric = group === 'single' ? 'thought' : group === 'polls' ? 'cached' : 'equivalent'
  function value(call) {
    if (metric === 'thought') return call.reasoningTokens
    if (!call.usage) return undefined
    return metric === 'cached' ? call.usage.cacheReadTokens : Math.round(equivalentTokens(call.usage))
  }
  const showWeekly = visible => visible.some(row => weeklyCall(row.call, rates) != null)
  return <UsagePages rows={rows} back={back} label={label} title={label(group)} name={name}
    metric={visible => showWeekly(visible) ? label(metric) + ' · ' + label('weekly') : label(metric)}
    value={(row, visible) => {
      const tokens = value(row.call)
      return <>{tokens == null ? label('unknown') : formatExactTokens(tokens, t)}
        {showWeekly(visible) && ' · ' + (formatWeekly(weeklyCall(row.call, rates)) ?? '—')}</>
    }}>
    {row => <CallUsage call={row.call} label={label} t={t} useProjection={useProjection} />}
  </UsagePages>
}

// 轮次和调用列表复用同一套 DSH 分页和返回操作。按原生位置保留选中行，数据刷新后重新取值。
export function UsagePages({ rows, back, label, title, name, metric, value, children }) {
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState()
  const start = Math.min(page, Math.floor((rows.length - 1) / batchSize)) * batchSize
  const visible = rows.slice(start, start + batchSize)
  const key = row => row.id ?? row.turn + '/' + (row.call?.step ?? row.call?.index ?? '')
  const item = visible.find(row => key(row) === selected)
  return <>
    <Heading title={!item && !back ? title : <button type="button" className={textButton} aria-label={label(item ? 'backToList' : 'back')}
      onClick={item ? () => setSelected(undefined) : back}>
      <IconChevronLeftOutlineMedium />{item ? name(item) : title}
    </button>}>
      {!item && metric(visible)}
    </Heading>
    {item ? children(item) : <dl className={dialog.details}>
      {visible.map(row => <Fragment key={key(row)}>
        <dt><button type="button" className={textButton} onClick={() => setSelected(key(row))}>
          {name(row)}<IconChevronRightOutlineRegular />
        </button></dt>
        <dd>{value(row, visible)}</dd>
      </Fragment>)}
      {rows.length > batchSize && <>
        <dt>
          <Button size="sm" disabled={!start} aria-label={label('previousPage')}
            onClick={() => setPage(start / batchSize - 1)} icon={<IconChevronLeftOutlineMedium />} />
          <Button size="sm" disabled={start + batchSize >= rows.length} aria-label={label('nextPage')}
            onClick={() => setPage(start / batchSize + 1)} icon={<IconChevronRightOutlineRegular />} />
        </dt>
        <dd>{start + 1}–{start + visible.length} / {rows.length}</dd>
      </>}
    </dl>}
  </>
}

export function UsageLink({ title, onClick, children }) {
  return <button type="button" className={textButton} aria-label={title} onClick={onClick}>
    {children}<IconChevronRightOutlineRegular />
  </button>
}

function EfficiencyReport({ title, turnId, useProjection, label, t }) {
  const calls = useProjection('codexCallDetails', turns => turnId ? turns.get(turnId) : turns)
  const usage = useProjection('tokenUsage', value => turnId ? undefined : value)
  const stats = useProjection('codexStats', value => turnId ? value?.byTurn.get(turnId) : value)
  const weekly = turnId ? stats?.weekly : usage && weeklyTotal(stats, usage)
  const report = useMemo(() => summarizeEfficiency(turnId ? [calls ?? []] : calls.values()), [calls, turnId])
  const { totals, measured, pollInput, runs, all } = report
  const [group, setGroup] = useState()
  if (group && report[group].length) return <CallGroup group={group} rows={report[group]}
    back={() => setGroup(undefined)} session={!turnId} label={label} t={t} useProjection={useProjection} />

  function drillDown(key, text) {
    if (!report[key].length) return text
    return <UsageLink title={label(key)} onClick={() => setGroup(key)}>{text}</UsageLink>
  }
  const help = [label('weights'), label('weeklyHelp'), label('note', { length: minimumRun, limit: reasoningLimit })].join('\n')
  return <>
    <Heading icon={<IconInspectOutlineRegular />} title={stats?.agents ? title + ' · ' + label('callCount', { count: stats.calls }) : title}
      help={help} label={label}>
      {drillDown('all', label(stats?.agents ? 'ownCalls' : 'callCount', { count: formatExactTokens(all.length, t) }))}
    </Heading>
    <dl className={dialog.details}>
      {measured !== all.length && <><dt>{label('measured')}</dt><dd>{measured}/{all.length}</dd></>}
      {stats?.incomplete && <><dt>{label('weeklyUsage')}</dt><dd>{label('usageIncomplete')}</dd></>}
      {(stats?.agents ? stats.usage : !!measured) && <Usage usage={stats?.agents ? stats.usage : totals} weekly={weekly}
        forkOnly={!turnId && !!stats?.inheritedUsage} label={label} t={t} />}
      <dt>{drillDown('polls', label('polls'))}</dt><dd>{report.polls.length}</dd>
      <dt>{label('pollInput')}</dt><dd>{pollInput == null ? label('unknown') : formatExactTokens(pollInput, t)}</dd>
      <dt>{drillDown('truncated', label('truncated'))}</dt><dd>{report.truncated.length}</dd>
      <dt>{drillDown('reads', label('reads'))}</dt><dd>{report.reads.length}</dd>
      <dt>{drillDown('single', label('single'))}</dt><dd>{label('series', { runs, calls: report.single.length })}</dd>
    </dl>
  </>
}

export function Efficiency({ turnId, useProjection, label, t }) {
  const title = label(turnId ? 'turn' : 'session')
  return <EfficiencyPill turn={!!turnId} title={title} text={label('efficiency')} icon={<IconInspectOutlineRegular />}>
    <EfficiencyReport {...{ title, turnId, useProjection, label, t }} />
  </EfficiencyPill>
}

const environmentFields = ['trigger', 'agentPath', 'cwd', 'model', 'effort', 'mode', 'workMode', 'permissionMode',
  'sandbox', 'profileId', 'approvalPolicy', 'approvalsReviewer']

/** 只展示原生轮次里保存的环境。保留配置标识，方便对照 Codex 配置文件。 */
export function TurnEnvironment({ environment, label }) {
  const title = label('environment')
  const icon = <IconInfoOutlineRegular />
  return <EfficiencyPill turn title={title} text={title} icon={icon}>
    <Heading title={title} icon={icon} />
    <dl className={dialog.details}>
      {environmentFields.map(key => {
        const value = environment[key]
        if (!value) return null
        const trigger = 'trigger.' + value
        return <Fragment key={key}>
          <dt>{label(key)}</dt>
          <dd className={dialog.route}>{key === 'trigger' && Object.hasOwn(efficiencyLabels.en, trigger) ? label(trigger) : value}</dd>
        </Fragment>
      })}
    </dl>
  </EfficiencyPill>
}
