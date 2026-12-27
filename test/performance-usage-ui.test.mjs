import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'
import { patchedDshSource } from '../scripts/patched-dsh-source.mjs'
import { projectCodexTurns } from '../src/client/native-chat/events.js'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { trajectoryCoordinates } from '../src/client/native-chat/trajectory.js'
import { applyUsageFrame, updateCodexStats } from '../src/client/native-dsh/rollout-projection.js'
import { includeSubagentUsage } from '../src/client/native-chat/subagent-usage.js'

// 用实际 DSH 底栏与轮尾组件验证数据契约。仅替换依赖浏览器的基础控件。
const primitives = `
  import { createElement, Fragment } from '${import.meta.resolve('react')}'
  export const Button = 'button', DisclosureRow = ({ title, collapsedContent, children }) => createElement(Fragment, null, title, collapsedContent, children),
    IconInspectOutlineRegular = 'i', IconSparkleRegular = 'i', TextShimmer = props => props.children
  export const IconPaperPlaneOutlineRegular = 'i', IconChevronUpOutlineRegular = 'i', IconWarningOutlineRegular = 'i',
    StateDot = 'span', UserMessageBubble = 'article'
  export let activateReference
  export const ReferenceChip = ({ label, title, onActivate }) => {
    activateReference = onActivate
    return createElement('button', { title }, label)
  }
  export const CodeBlock = ({ code }) => createElement('pre', null, code),
    DiffBlock = 'pre', ReadBlock = 'pre', SearchBlock = 'pre', TerminalBlock = 'pre',
    WebBlock = 'pre', InspectButton = 'button', Tag = 'span', diffTotals = () => ({})
  export const IconAgentsOutlineRegular = 'i', IconApiOutlineRegular = 'i', IconBrowseOutlineRegular = 'i',
    IconChecklistOutlineRegular = 'i', IconClockOutlineRegular = 'i', IconCordisPluginOutlineRegular = 'i',
    IconCursorOutlineRegular = 'i', IconDeliverDocRegular = 'i', IconEditOutlineRegular = 'i', IconGlobeOutlineRegular = 'i',
    IconHubOutlineRegular = 'i', IconQuestionOutlineRegular = 'i', IconSearchOutlineRegular = 'i', IconSkillOutlineRegular = 'i',
    IconCodeOutlineRegular = 'i', IconPlayOutlineRegular = 'i', IconEllipsisOutlineRegular = 'i'
  export const IconChevronLeftOutlineMedium = 'i', IconChevronRightOutlineRegular = 'i', IconInfoOutlineRegular = 'i'
  export const IconGaugeOutlineRegular = 'i', IconDatabaseOutlineRegular = 'i',
    IconBranchOutlineRegular = 'i', IconCheckOutlineRegular = 'i', IconCopyOutlineRegular = 'i'
  export const Tooltip = props => props.children, useDismissOnOutsidePointer = () => {}, useClipboardCopy = () => ({})
  export const HoverCard = Tooltip, ImageLightbox = () => null, MarkdownText = () => null,
    IconChevronDownOutlineRegular = 'i', SegmentedControl = () => null, Switch = () => null
`
let loadPatched
const statsSource = await patchedDshSource('@deepseek-ai/dsh-experimental-client-ui-stats', './dsh-stats.patch')
statsSource.setup({ onLoad: (_, load) => { loadPatched = load } })
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-client-store') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        'export const createSnapshotStore = value => ({ getSnapshot: () => value, set: next => { value = next } })') }
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-trajectory/src/client/TrajectoryView.tsx') {
      return { shortCircuit: true, url: 'data:text/javascript,export function TrajectoryView() {}' }
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives' || specifier === '@deepseek-ai/dsh-client-ui-primitives/client') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(primitives) }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: url.endsWith('/MessageIconActions.module.css')
      ? 'export default { actions: "message-actions" }' : 'export default {}' }
    const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
    if (!loader) return next(url, context)
    const source = loadPatched({ path: fileURLToPath(url) })?.contents ?? readFileSync(new URL(url), 'utf8')
    const { code } = transformSync(source, { loader, jsx: 'automatic' })
    return { format: 'module', shortCircuit: true, source: code }
  },
})
const { installPerformanceUsage } = await import('../src/client/native-dsh/performance-usage.jsx')
const { AgentUsageDetails } = await import('../src/client/native-dsh/subagent-usage.jsx')
const { installReplyActions } = await import('../src/client/native-dsh/reply-actions.jsx')
const { installForkSource } = await import('../src/client/native-dsh/fork-source.jsx')
const reference = await import('@deepseek-ai/dsh-client-ui-primitives')
const { installThreadReferences } = await import('../src/client/native-dsh/thread-references.jsx')
const { installToolRows } = await import('../src/client/native-dsh/tool-rows.jsx')
const { installModelCalls } = await import('../src/client/native-dsh/model-calls.jsx')
const { toolDefinition } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/tool.ts')
const { ToolCallTree } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/ToolCallTree.tsx')
const { SourceCodeRow } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/source-code-row.tsx')
const { WebRow } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/web-row.tsx')
const { searchCardModel } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/search-card-model.ts')
const { installTurnViews } = await import('../src/client/native-dsh/turn-views.jsx')
const { createStatsRows } = await import('../src/client/native-dsh/stats.js')
const { StatsView } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/StatsView.tsx')
const { zh: stats } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/locales.ts')
const { foldEvent, stepMetrics } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-fold.ts')
const { aggregateTurn } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-aggregate.ts')
const { zh: conversation } = await import('@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts')
const { ActivityPill, UsagePill } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx')
const { TurnTailNodeView } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnTailNodeView.tsx')
const { TurnProcessNodeView } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnProcessNodeView.tsx')
const { zh } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/locale.ts')
const { zh: common } = await import('@deepseek-ai/dsh-client-locale/src/locales/zh.ts')
hook.deregister()

test('分叉横条只显示同一来源的上一级标题，开关、改名和删除立即反映到标题栏', () => {
  let setting, labels
  const opened = []
  const header = { component: () => createElement('header') }
  const ctx = {
    effect: run => run(), on: () => () => {}, inject: (_, run) => run(ctx),
    uiWorkspace: { openSession: id => opened.push(id) },
    slots: { entries: () => [header], inject: (_, run) => run(), register: options => { setting = options.inject() } },
    locale: { register: (_, copy) => { labels = copy.zh }, bind: () => key => labels[key] },
  }
  installForkSource(ctx)
  const session = { forkedFromId: 'agy:source' }
  const byId = { source: { displayTitle: '另一个来源' }, 'agy:source': { displayTitle: '原会话' } }
  const render = (sessionId = 'agy:branch') => renderToStaticMarkup(createElement(header.component, {
    sessionId, useSession: read => read(session), useSessions: read => read({ byId }),
  }))
  assert.equal(render(), '<header></header>')
  setting.change(true)
  assert.match(render(), /分叉自.*原会话/)
  byId['agy:source'].displayTitle = '新标题'
  assert.match(render(), /分叉自.*新标题/)
  reference.activateReference()
  session.forkedFromId = 'work:source'
  byId['work:source'] = { displayTitle: 'OpenCode 原会话' }
  assert.match(render('work:branch'), /分叉自.*OpenCode 原会话/)
  reference.activateReference()
  assert.deepEqual(opened, ['agy:source', 'work:source'])
  session.subagent = {}
  assert.equal(render('work:branch'), '<header></header>')
  delete session.subagent
  delete byId['work:source']
  assert.equal(render('work:branch'), '<header></header>')
})

function statsTable() {
  const slot = { options: { id: 'stats' }, inject: () => ({}), component: StatsView }
  const text = dict => (key, values) => dict[key].replace(/\{(\w+)\}/g, (_, name) => values[name])
  let labels, snapshot
  const eventSource = { subscribe: () => () => {}, getSnapshot: () => snapshot }
  const ctx = {
    effect: install => install(), on: () => () => {},
    inject: (_, install) => install(ctx),
    slots: { entries: () => [slot] }, sessions: { binding: () => ({ eventSource }) },
    locale: { register: (_, copy) => { labels = copy.zh }, bind: () => text(labels) },
  }
  installTurnViews(ctx, true)
  return (entries, turns, { hasMore = false, id = 'codex:test', projections = {}, preferences = {} } = {}) => {
    const coordinates = trajectoryCoordinates(entries)
    snapshot = { entries, hasMore, readCodexTrajectory: () => coordinates }
    return renderToStaticMarkup(createElement(slot.component, {
      ...slot.inject(id), t: text(stats), useStats: read => read({ turns, stepCount: turns.length }),
      usePreferences: read => read({ mode: 'all', contextMode: 'latest', showTotals: true, ...preferences }),
      useProjection: (key, select = value => value) => select(projections[key]),
    }))
  }
}

test('统计表与轨迹按同一窗口编号，补页只改变显示和无障碍标签', () => {
  const table = statsTable()
  const page = (id, options) => projectCodexTurns([{ id, status: 'completed', startedAt: 1,
    items: [{ id, type: 'agentMessage', text: '回答', completedAtMs: 2000 }] }], options)
  const newest = page('new')
  const { data: { turn }, seq } = newest[0].event
  const older = page('old', { beforeTurn: turn, beforeSeq: seq })
  const render = (pages, hasMore, id = 'codex:test') => {
    const turns = pages.map(entries => {
      const step = stepMetrics(entries.reduce((state, { event }) => foldEvent(state, event), undefined))
      return aggregateTurn(step.turn, [step])
    })
    const html = table(pages.flat(), turns, { hasMore, id })
    return [...html.matchAll(/<tr data-turn="(\d+)"[^>]*><td[^>]*><button[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/button>/g)]
      .map(([, key, aria, title]) => [Number(key), aria, title])
  }
  assert.deepEqual(render([newest], false), [[turn, '展开或折叠第 1 轮', '第 1 轮']])
  assert.deepEqual(render([newest], true), [[turn, '展开或折叠已加载第 1 轮', '已加载第 1 轮']])
  assert.deepEqual(render([older, newest], false), [
    [turn - 1, '展开或折叠第 1 轮', '第 1 轮'], [turn, '展开或折叠第 2 轮', '第 2 轮'],
  ])
  assert.deepEqual(render([page('native', { beforeTurn: 8 })], true, 'native'), [[7, '展开或折叠第 7 轮', '第 7 轮']])
})

test('ACP 统计页在同一会话区分 agy 模型调用和普通聊天步骤，缺失的缓存与用量保持未知', t => {
  const mode = globalThis.__DSH_CODEX_WEB_MODE__
  globalThis.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: 'custom' }] }
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = mode })
  const log = [
    { kind: 'prompt', content: [{ type: 'text', text: 'run' }], time: 100 },
    { kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'demo' }, time: 200 },
    { kind: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' }, time: 700 },
    { kind: 'done', time: 1100 },
    { kind: 'prompt', content: [{ type: 'text', text: 'next' }], time: 1200 },
    { kind: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } }, time: 1300 },
    { kind: 'done', time: 1400 },
  ]
  const entries = projectAcpEvents(log, 'idle', 'custom')
  const projections = acpProjections({ log, agyCalls: { 1: [{ tools: ['a'], usage: { inputTokens: 100, outputTokens: 10 } }] } })
  const html = statsTable()(entries, [], { id: 'custom:test', projections }).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert.match(html, /模型调用 #1.*demo.*0.10K.*0.01K.*500 ms/)
  assert.match(html, /聊天步骤 1.*answer/)
  assert.match(html, /已记录用量.*2 轮.*1 次调用/)
  assert.doesNotMatch(html, /NaN|0\.00%|周额度/)
})

test('统计表逐次归属并行和跨响应的工具，整轮与会话合计复用聊天读数', () => {
  const table = statsTable()
  const command = (id, start, end) => ({ type: 'commandExecution', command: 'pwd', id,
    startedAtMs: start, completedAtMs: end, status: 'completed', exitCode: 0 })
  const entries = projectCodexTurns([{ id: 't', status: 'completed', startedAt: 1, items: [
    { id: 'a', type: 'agentMessage', text: '准备' },
    command('fast', 1200, 1500), command('next', 1700, 1800),
    { id: 'r', type: 'agentMessage', text: '已完成' },
    command('slow', 1250, 2100),
  ] }])
  const turn = entries[0].event.data.turn
  const turns = [{ ...aggregateTurn(turn, []), prompt: '执行测试' }]
  const usage = { uncachedInputTokens: 20, cacheReadTokens: 70, cacheWriteTokens: 10, outputTokens: 40 }
  const calls = [
    { index: 0, messageId: 'a', tools: [{ id: 'group', start: 1100, end: 1600 }], usage, time: 1100 },
    { index: 1, tools: [{ id: 'next' }], usage },
    { index: 2, messageId: 'r', usage }, { index: 3, usage },
  ]
  const projections = {
    codexCallDetails: new Map([['t', calls]]),
    codexStats: updateCodexStats(undefined, {
      t: { calls: 4, durationMs: 4000, ttftMs: 250, usage: { ...usage, uncachedInputTokens: 320, outputTokens: 160 } },
      old: { calls: 1, durationMs: 1000, ttftMs: 750, usage },
    }),
    tokenUsage: { ...usage, uncachedInputTokens: 1320, outputTokens: 300 },
  }
  const render = (preferences, data = projections) => table(entries, turns, { hasMore: true, projections: data, preferences })
  const rows = html => [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
    .map(match => match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  const [head, row, first, second, third, fourth, total] = rows(render())
  assert.match(head, /轮次.*模型调用/)
  assert.match(row, /已加载第 1 轮.*执行测试.*0.10K.*0.16K.*250 ms.*40.0 tok\/s.*4.00 s/)
  assert.match(first, /模型调用 #1.*bash.*×2.*0.10K.*0.04K.*70.00%.*1.15 s/)
  assert.doesNotMatch(first, /起始时间未知/)
  assert.match(render(), /用量记录时间/)
  assert.match(second, /模型调用 #2.*bash.*100 ms/)
  assert.match(third, /模型调用 #3.*已完成/)
  assert.match(fourth, /模型调用 #4.*0.04K/)
  assert.match(total, /全量合计.*2 轮.*5 次调用.*1.4K.*0.30K.*500 ms.*40.0 tok\/s.*5.00 s/)
  assert.match(rows(render({ contextMode: 'cumulative' }))[1], /0.40K/)
  assert.doesNotMatch(render({ showTotals: false }), /全量合计/)
  const legacy = rows(render({}, {}))
  assert.match(legacy[2], /聊天步骤/)
  assert.match(legacy.at(-1), /本窗口合计/)
  assert.doesNotMatch(legacy.slice(2).join(' '), /模型调用 #/)
})

test('统计页按逐次模型汇总周额度，只有分支的会话合计标明新增范围', () => {
  const table = statsTable()
  const entries = projectCodexTurns([{ id: 't', status: 'completed',
    items: [{ id: 'answer', type: 'agentMessage', text: '回答' }] }])
  const turns = [aggregateTurn(entries[0].event.data.turn, [])]
  const usage = { uncachedInputTokens: 20, cacheReadTokens: 70, cacheWriteTokens: 0, outputTokens: 10, totalTokens: 100 }
  const total = { ...usage, uncachedInputTokens: 40, cacheReadTokens: 140, outputTokens: 20, totalTokens: 200 }
  const codexCallDetails = new Map([['t', [
    { index: 0, usage, weekly: [0, 0.37] }, { index: 1, usage, weekly: [1, 0.01], messageId: 'answer' },
  ]]])
  const codexStats = applyUsageFrame(undefined, { weeklyRates: [0.1, 0.2], turnStats: { t: { calls: 2, usage: total } } }, codexCallDetails)
  const weekly = tokenUsage => [...table(entries, turns, { projections: { codexCallDetails, codexStats, tokenUsage } })
    .matchAll(/周额度 ≈([\d.]+)%/g)].map(match => match[1])
  const rows = ['0.039', '0.037', '0.002']
  assert.deepEqual(weekly(total), [...rows, '0.039'])
  assert.deepEqual(weekly(undefined), [...rows, '0.039'])
  assert.deepEqual(weekly({ ...total, totalTokens: 500, outputTokens: 320 }), rows)
  const agents = includeSubagentUsage(codexStats, total, [{ id: 'child', turnId: 't', usage, calls: 1, weekly: 0.011 }])
  const combined = table(entries, turns, { projections: { codexCallDetails, codexStats: agents, tokenUsage: agents.usage } })
  assert.deepEqual([...combined.matchAll(/周额度 ≈([\d.]+)%/g)].map(match => match[1]), ['0.05', '0.037', '0.002', '0.05'])
  assert.match(combined, /全量合计.*3 次调用/)
  const inheritedUsage = { ...usage, outputTokens: 210, totalTokens: 300 }
  const tokenUsage = { ...total, uncachedInputTokens: 60, cacheReadTokens: 210, outputTokens: 230, totalTokens: 500 }
  const fork = updateCodexStats(codexStats, { t: { ...codexStats.byTurn.get('t'), inheritedUsage } })
  const html = table(entries, turns, { projections: { codexCallDetails, codexStats: fork, tokenUsage } })
  assert.match(html, /全量合计.*周额度（本分支新增）≈0.039%/)
  assert.equal(html.match(/本分支新增/g).length, 1)
  const window = table(entries, turns, { projections: { codexCallDetails, codexStats: fork } })
  assert.match(window, /本窗口合计.*周额度 ≈0.039%/)
  assert.doesNotMatch(window, /本分支新增/)
})

test('统计表按轮和调用合并同类时间，压缩显示前后变化并保持原始输入和计数', () => {
  const table = statsTable()
  const command = (id, startedAtMs, completedAtMs) => ({ type: 'commandExecution', id, startedAtMs, completedAtMs,
    command: 'pwd', status: 'completed', exitCode: 0 })
  const entries = projectCodexTurns([{ id: 't', status: 'completed', startedAt: 1, durationMs: 3200,
    items: [command('a', 1300, 1850), command('b', 1550, 1900), { type: 'contextCompaction', id: 'c' }] }])
  const turns = [aggregateTurn(entries[0].event.data.turn, [])]
  const span = (startedAt, endedAt) => ({ startedAt, endedAt })
  const usage = { uncachedInputTokens: 550, cacheReadTokens: 700, outputTokens: 100 }
  const calls = [
    { index: 0, tools: [{ id: 'a' }, { id: 'b' }], usage, reasoningSpans: [span(1000, 1550), span(1200, 1300)] },
    { index: 1, usage, reasoningSpans: [span(1450, 1600)], replySpans: [span(1550, 1550)] },
    { index: 2, usage, compaction: { before: 1200, after: 300 } },
    { index: 3, usage, compaction: { before: 0, after: 12 } },
  ]
  const projections = { codexCallDetails: new Map([['t', calls]]) }
  const html = table(entries, turns, { projections })
  const rows = [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)].map(row => row[1].replace(/<[^>]+>/g, ' '))
  assert.match(rows[1], /推理 600 ms · 回复 0 ms · 工具 600 ms/)
  assert.match(rows[2], /900 ms.*推理 550 ms · 工具 600 ms/)
  assert.match(rows[3], /推理 150 ms · 回复 0 ms/)
  assert.match(rows[4], /模型调用 #3.*压缩.*1,200 → 300 \(−75.0%\).*1.3K/)
  assert.match(rows[5], /0 → 12/)
  assert.doesNotMatch(html, /NaN|Infinity/)
  assert.match(rows.at(-1), /4 次调用/)
})

test('统计明细的工具参数保留全部预设回答，工具结果只记录实际答复', () => {
  const reply = { questionItemId: '["request_user_input_async","source",0]', question: '环境？', answer: '其他环境' }
  const text = `<send_user_message_question_reply>${JSON.stringify(reply)}</send_user_message_question_reply>`
  const entries = projectCodexTurns([{ id: 't', status: 'completed', items: [
    { id: 'source', type: 'agentMessage', questions: [{ title: reply.question, options: ['测试', '生产'] }] },
    { id: 'reply', type: 'userMessage', content: [{ type: 'text', text }] },
  ] }])
  const [row] = createStatsRows()({ entries }, { turns: [] }).turns
  const [call] = row.steps.flatMap(step => step.calls)
  assert.equal(call.name, 'ask_user_question')
  assert.deepEqual(JSON.parse(call.args).questions[0].options, [{ label: '测试' }, { label: '生产' }])
  assert.deepEqual(JSON.parse(call.text).answers, [{ id: '0', selected: [], custom: reply.answer }])
})

test('迟到的工具归属与计时只更新所属轮，缺失和倒置的区间不能计为零', () => {
  const project = createStatsRows()
  const entries = projectCodexTurns([
    { id: 'old', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: '早先回复' }] },
    { id: 't', status: 'completed', items: [
      { id: 'a', type: 'commandExecution', command: 'pwd', status: 'completed', startedAtMs: 100 },
      { id: 'b', type: 'commandExecution', command: 'pwd', status: 'completed', startedAtMs: 200, completedAtMs: 150 },
      { id: 'c', type: 'commandExecution', command: 'pwd', status: 'completed', startedAtMs: 300, completedAtMs: 300 },
    ] },
  ])
  const window = { entries }
  const native = { turns: [] }
  const rows = calls => project(window, native, new Map([['t', calls]])).turns
  const before = rows([{ index: 0, tools: [{ id: 'a' }] }])
  assert.equal(before[1].steps[1].codexKind, 'pending')
  const after = rows([{ index: 0, tools: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }])
  assert.equal(before[0], after[0])
  assert.equal(after[1].steps.length, 1)
  assert.deepEqual(after[1].steps[0].calls.map(item => item.ms), [null, null, 0])
  assert.equal(after[1].tool, 0)
  assert.equal(after[1].toolWall, 0)
  assert.equal(after[1].steps[0].model, null)
  assert.equal(after[1].steps[0].ttft, null)
  assert.equal(after[1].steps[0].tps, null)
  assert.equal(after[1].steps[0].context, null)
})

test('统计窗口只平均有首 Token 的轮次，旧记录累计输入和真实零值不会丢失', () => {
  const entries = projectCodexTurns(['a', 'b', 'c'].map(id => ({ id, status: 'completed',
    items: [{ id, type: 'agentMessage', text: '回答' }] })))
  const usage = { uncachedInputTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 0, outputTokens: 0 }
  const stats = updateCodexStats(undefined, {
    a: { usage, durationMs: 1000, ttftMs: 0 }, b: { usage: { ...usage, outputTokens: 200 }, durationMs: 3000, ttftMs: 600 },
    c: { durationMs: 3000 }, outside: { usage, durationMs: 6000, ttftMs: 1000 },
  })
  const snapshot = createStatsRows()({ entries }, { turns: [] }, new Map(), stats)
  assert.equal(snapshot.sessionTotals, undefined)
  assert.equal(snapshot.turns[0].context, null)
  assert.equal(snapshot.turns[0].cumulativeInput, 200)
  assert.equal(snapshot.turns[0].tps, 0)
  assert.equal(snapshot.windowTotals.context, 400)
  assert.equal(snapshot.windowTotals.ttft, 300)
  assert.equal(snapshot.windowTotals.tps, 50)
  assert.equal(snapshot.windowTotals.wall, 7000)
})

test('长会话补页和原生统计迟到时保留调用明细，流式预览不参与计数', () => {
  const project = createStatsRows()
  const entries = projectCodexTurns([{ id: 'live', status: 'inProgress', items: [
    { id: 'message', type: 'agentMessage', text: '执行中' },
  ] }], { previews: [{ itemId: 'preview', text: '未落盘', startedAtMs: 123 }] })
  const start = entries[0].event
  const calls = new Map([['live', [{ index: 0, messageId: 'message' }]]])
  const window = { entries }
  const initial = project(window, { turns: [] }, calls).turns[0]
  const native = { turns: [{ turn: start.data.turn, prompt: '用户输入', compactions: [{ startTime: 123 }] }] }
  const later = project(window, native, calls).turns[0]
  assert.equal(later.prompt, '用户输入')
  assert.equal(later.compactions.length, 1)
  assert.equal(later.steps, initial.steps)
  assert.equal(later.steps.length, 1)
  const earlier = projectCodexTurns(Array.from({ length: 1000 }, (_, index) => ({
    id: String(index), status: 'completed', items: [{ type: 'agentMessage', id: 'before', text: '之前' }],
  })), { beforeTurn: start.data.turn, beforeSeq: start.seq })
  const loaded = project({ entries: [...earlier, ...entries] }, native, calls)
  assert.equal(loaded.turns.length, 1001)
  assert.equal(loaded.turns.at(-1).steps, initial.steps)
  assert.equal(loaded.stepCount, 1)
})

test('工具节点使用 conversation 词典时，模型调用仍按 chat 词典分隔千位', () => {
  const tool = { options: { key: 'tool-call' }, inject: () => ({}), component: ({ t }) => t('quote.remove') }
  const dictionaries = { chat: zh, conversation }
  const locale = {
    register: (ns, labels) => { dictionaries[ns] = labels.zh },
    bind: ns => (key, values) => (dictionaries[ns][key] ?? common[key] ?? key)
      .replace(/\{(\w+)\}/g, (_, name) => values[name]),
  }
  installModelCalls({
    effect: install => install(), on: () => () => {}, locale,
    slots: { entries: slot => slot === 'conversation.chat.node' ? [tool] : [] },
  }, () => true)
  const call = { number: 22, reasoningTokens: 2187, detail: { index: 21, reasoningTokens: 2187 } }
  const turns = new Map([['turn', new Map([['tool', call]])]])
  const html = renderToStaticMarkup(createElement(tool.component, {
    t: locale.bind('conversation'), useProjection: (_, select) => select(turns),
    node: { location: { turn: { start: { data: { codexTurnId: 'turn' } } } }, data: { root: { callId: 'tool' } } },
  }))
  assert.match(html, /aria-label="模型调用 #22 · 推理 2,187 tokens"/)
  assert.match(html, /aria-haspopup="dialog"/)
  assert.match(html, /移除引用/)
  assert.doesNotMatch(html, /number\.groupSeparator/)
})

function toolNode(entries) {
  let state
  for (const { event } of entries) {
    const match = toolDefinition.match(event)
    if (match) state = match.role === 'start' ? toolDefinition.start({}, { event }) : toolDefinition.update({ state }, { event })
  }
  return { location: { turn: { start: entries[0].event } }, data: { root: state.root } }
}

for (const [server, program, title, code] of [
  ['cua_repl', 'cua_run_code', '查找当前可用的 DSH 页面', 'await cua.getState()'],
  ['node_repl', 'run_code', '保存拳击拟音原件', 'nodeRepl.write(123)'],
]) {
  test(`Codex ${server} 在运行和回放时都用 DSH 程序行展示操作标题，保留代码与完整回执`, () => {
    const render = toolRenderer()
    const args = { code, title, timeout_ms: 120000 }
    const result = { content: [{ type: 'text', text: '说明' }, { type: 'text', text: '{"payload":[]}' }] }
    const item = { id: 'script', type: 'mcpToolCall', server, tool: 'js', arguments: args }
    for (const status of ['inProgress', 'completed']) {
      const entries = projectCodexTurns([{ id: 'turn', status, items: [{ ...item, status, result }] }])
      const node = toolNode(entries)
      const html = render(node, false)
      assert.ok(html.includes(`data-program-call="${program}"`))
      assert.ok(html.includes(title))
      assert.doesNotMatch(html, /getState|nodeRepl|js · (cua|node)_repl/)
      const root = node.data.root
      assert.deepEqual(JSON.parse((root.call ?? root).argsRaw), { ...args, description: args.title })
      if (status === 'completed') {
        const expanded = render(node, true)
        assert.ok(expanded.includes('<pre>' + code + '</pre>'))
        assert.match(expanded, /说明.*payload/s)
        assert.deepEqual(JSON.parse(root.content[0].text), result)
      } else assert.equal(root.phase, 'start')
    }
    assert.equal(args.description, undefined)
  })
}

test('跨会话气泡和发送回执跟随目录标题，原生来信和不匹配的工具保持原样', () => {
  const tool = { options: { key: 'tool-call' }, inject: () => ({}), component: ToolCallTree }
  const incoming = ['turn-trigger', 'context'].map(key => ({ options: { key }, component: () => '原生来信' }))
  const byId = { 'codex:target': { displayTitle: '当前标题' } }
  const sessions = { list: { getSnapshot: () => ({ byId }), subscribe: () => () => {} } }
  const dictionaries = new Map()
  const ctx = {
    sessions, get: key => ctx[key], inject: (_, install) => install(ctx), effect: install => install(), on: () => () => {},
    uiConversation: { userText: { register() {} } },
    locale: { register: (id, labels) => dictionaries.set(id, labels.zh), bind: id => key => dictionaries.get(id)?.[key] },
    slots: { inject() {}, entries: slot => slot === 'conversation.chat.node' ? [tool, ...incoming] : [] },
  }
  const delegate = installThreadReferences(ctx, {}, new AbortController().signal, id => 'codex:' + id, [])
  installToolRows(ctx, () => true, delegate)
  for (const view of incoming) {
    const source = { kind: 'agent-message', senderSessionId: 'target' }
    const render = () => renderToStaticMarkup(createElement(view.component, {
      node: { data: { source, content: [{ type: 'text', text: '来信 <a> & 正文' }] } },
    }))
    assert.equal(render(), '原生来信')
    source.codexDelegation = true
    const bubble = render()
    assert.match(bubble, /由 Codex 从.*当前标题.*发来.*<article.*来信 &lt;a&gt; &amp; 正文/s)
    assert.doesNotMatch(bubble, /收到任务消息|来自会话|显示更多/)
  }
  const call = { type: 'mcpToolCall', id: 'create', tool: 'create_thread', server: 'dsh_codex_tasks',
    arguments: { title: '请求标题', prompt: '发出的正文' }, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ threadId: 'target', state: 'sent' }) }] } }
  function render(item, expanded = false) {
    const node = toolNode(projectCodexTurns([{ id: 'turn', status: 'completed', items: [item] }]))
    return renderToStaticMarkup(createElement(tool.component, {
      node, sessionId: 'codex:source', t: key => conversation[key], useDisclosure: () => ({ expanded }),
      useContextMenu: () => ({}), useHostInfo: () => undefined, usePresentation: () => false,
      renderSlot: (_, owner, { fallback }) => fallback,
    }))
  }
  assert.match(render(call), /已创建会话.*<button.*当前标题/s)
  assert.doesNotMatch(render(call), /发出的正文|请求标题/)
  byId['codex:target'].displayTitle = '修改后的标题'
  assert.match(render(call, true), /修改后的标题.*已投递.*发出的正文/s)
  const followup = { ...call, tool: 'send_message_to_thread', arguments: { threadId: 'target', prompt: '追加内容' } }
  assert.match(render(followup, true), /已发送消息.*修改后的标题.*追加内容/s)
  const failed = { ...followup, status: 'failed', error: { message: '目标忙碌。\n稍后重试。' }, result: null }
  assert.match(render(failed, true), /发送消息失败.*追加内容.*目标忙碌。\n稍后重试。/s)
  assert.doesNotMatch(render(failed), /已发送消息|已投递/)
  assert.doesNotMatch(render({ ...call, server: 'third-party' }), /已创建会话|修改后的标题/)
  delete byId['codex:target']
  assert.match(render(call), /请求标题/)
  assert.match(render(followup), /target/)
})

test('Codex 页内查找显示查找词和目标页，展开后可核对输入和原始结果', () => {
  const search = { options: { key: 'web_search' }, component: WebRow }
  installToolRows({
    effect: install => install(), on: () => () => {}, locale: { bind: () => key => key },
    slots: { entries: slot => slot === 'tool.call.toolview' ? [search] : [] },
  }, id => id === 'codex')
  const url = 'https://example.org/docs/cli/reference/'
  const find = { type: 'findInPage', url, pattern: '--server' }
  function render(action, expanded, sessionId = 'codex') {
    const item = { id: 'web', type: 'webSearch', action, results: [{ ref_id: 'turn18view0', domain: 'example.org' }] }
    const { data: { root } } = toolNode(projectCodexTurns([{ id: 'turn', status: 'completed', items: [item] }]))
    return renderToStaticMarkup(createElement(search.component, {
      block: root, toolName: root.call.name, phase: 'result', sessionId, t: key => conversation[key],
      useDisclosure: () => ({ expanded }), useContextMenu: () => ({ getTriggerProps: () => undefined }),
    }))
  }
  const summary = render(find, false)
  assert.match(summary, /网页搜索/)
  assert.ok(summary.includes('--server · ' + url), summary)
  const details = render(find, true)
  assert.match(details, /输入.*url.*example\.org\/docs\/cli\/reference\/.*pattern.*--server.*输出.*turn18view0/s)
  assert.doesNotMatch(render(find, false, 'native'), /example\.org/)
  const ordinary = { type: 'search', queries: ['one', 'two'] }
  assert.equal(render(ordinary, true), render(ordinary, true, 'native'))
})

test('截断的 Grok Glob 在原生路径卡只显示一次，导出和原生会话仍可取得结果正文', () => {
  const tool = { options: { key: 'tool-call' }, inject: () => ({}), component: ToolCallTree }
  installToolRows({
    effect: install => install(), on: () => () => {}, locale: { bind: () => key => key },
    slots: { entries: slot => slot === 'conversation.chat.node' ? [tool] : [] },
  }, id => id === 'acp')
  const log = [{ kind: 'update', time: 1, update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'id', name: 'glob', kind: 'search', status: 'completed',
    rawInput: { pattern: '*.js' }, rawOutput: { files: ['a.js', 'b.js'], total: 9, truncated: true },
  } }]
  const node = toolNode(projectAcpEvents(log, 'idle', 'grok', new Map(), '/work', { agentHost: true }))
  function render(sessionId) {
    let search
    renderToStaticMarkup(createElement(tool.component, {
      node, sessionId, t: key => conversation[key], useDisclosure: () => ({ expanded: true }),
      useContextMenu: () => ({}), useHostInfo: () => undefined, usePresentation: () => false,
      renderSlot: (_, owner) => { search = searchCardModel(owner.block); return null },
    }))
    return search
  }
  const { card, recovery } = render('acp')
  assert.deepEqual(card, { kind: 'paths', paths: ['a.js', 'b.js'], total: 9, truncated: true })
  assert.equal(recovery, undefined)
  assert.equal(render('native').recovery, 'a.js\nb.js')
  assert.equal(node.data.root.content[0].text, 'a.js\nb.js')
})

function toolRenderer() {
  const tool = { options: { key: 'tool-call' }, inject: () => ({}), component: ToolCallTree }
  const t = key => conversation[key]
  const dictionaries = new Map([['chat', zh]])
  const ctx = {
    effect: install => install(), on: () => () => {},
    locale: { register: (id, labels) => dictionaries.set(id, labels.zh), bind: id => key => dictionaries.get(id)?.[key] },
    slots: { entries: slot => slot === 'conversation.chat.node' ? [tool] : [] },
  }
  installToolRows(ctx, id => id === 'codex' || id === 'acp', undefined, id => id === 'codex')
  installModelCalls(ctx, id => id === 'codex')
  return (node, expanded, sessionId = 'codex') => renderToStaticMarkup(createElement(tool.component, {
    node, sessionId, t, useDisclosure: () => ({ expanded }), useProjection: () => undefined,
    useContextMenu: () => ({}), useHostInfo: () => undefined, usePresentation: () => false,
    renderSlot: (_, owner, { entryKey, fallback }) => entryKey === 'run_code' || entryKey === 'cua_run_code'
      ? createElement(SourceCodeRow, { ...owner, t }) : fallback,
  }))
}

test('带标题的通用调用在运行中与回放时都优先显示对象，不取首个任意参数', () => {
  const render = toolRenderer()
  for (const status of ['inProgress', 'completed']) {
    for (const [extra, expected] of [[{}, '整理笔记'], [{ path: '/work/file' }, '/work/file']]) {
      const item = { type: 'mcpToolCall', id: 'note', server: 'sample', tool: 'save', status,
        arguments: { token: 'secret', title: '整理笔记\n说明正文', ...extra } }
      const node = toolNode(projectCodexTurns([{ id: 'turn', status, items: [item] }]))
      const html = render(node, false)
      assert.ok(html.includes('save · ' + expected), html)
      assert.doesNotMatch(html, /secret|说明正文/)
    }
  }
})

test('Codex 媒体工具运行和回放只摘要请求范围，展开保留原文，其他来源同名工具沿用通用行', () => {
  const render = toolRenderer()
  const audio = { tool: 'sound.generate_audio', arguments: { caption: { description: '提示正文' }, seconds: 5.8 } }
  const video = { tool: 'video_understanding.video_view', arguments: { source_ref: 'video-id', start: 0, end: 96.4, fps: 4 } }
  function node(fields, status = 'completed') {
    const item = { id: 'media', type: 'mcpToolCall', server: 'codex_apps', status, result: { message: '完整回执' }, ...fields }
    return toolNode(projectCodexTurns([{ id: 'turn', status, items: [item] }]))
  }
  for (const status of ['inProgress', 'completed']) {
    const generated = render(node(audio, status), false)
    assert.match(generated, /data-tool="codex_apps.sound.generate_audio"/)
    assert.match(generated, /生成音频.*5\.8 秒/s)
    assert.doesNotMatch(generated.replace(/<[^>]+>/g, ''), /提示正文|caption|codex_apps/)
    const viewed = render(node(video, status), false)
    assert.match(viewed, /查看视频.*00:00–01:36\.4 · 4 fps/s)
    assert.doesNotMatch(viewed.replace(/<[^>]+>/g, ''), /video-id|codex_apps/)
  }
  assert.match(render(node(audio), true), /输入.*提示正文.*输出.*完整回执/s)
  assert.match(render(node(video), true), /输入.*video-id.*输出.*完整回执/s)
  const partial = args => render(node({ tool: video.tool, arguments: args }), false)
  assert.match(partial({ start: 3601.05, fps: 0.0049382716049382715 }), /01:00:01\.05–… · 0\.004938 fps/)
  assert.match(partial({ end: 42 }), /…–00:42/)
  assert.match(partial({ fps: 0.25 }), /查看视频.*0\.25 fps/s)
  assert.doesNotMatch(partial({ start: null, fps: 'invalid' }), /查看视频|NaN/)
  assert.doesNotMatch(render(node({ ...audio, server: 'other' }), false), /生成音频/)
  assert.doesNotMatch(render(node(video), false, 'acp'), /查看视频/)
  const failure = render(node({ ...audio, error: { message: '生成失败' } }, 'failed'), false)
  assert.match(failure, /sound\.generate_audio · 生成失败/)
  assert.doesNotMatch(failure, /5\.8 秒/)
})

test('Codex 和 ACP 共用失败与操作对象摘要，展开仍保留完整参数和结构化结果', () => {
  const render = toolRenderer()
  const result = { content: [{ type: 'text', text: "An error occurred invoking 'search_files': 本机查询正忙，请稍后重试。" }],
    structuredContent: null, _meta: null }
  const item = { id: 'mcp', type: 'mcpToolCall', tool: 'search_files', status: 'failed', arguments: { text: '燕云十六声' }, result }
  const entries = projectCodexTurns([{ id: 'turn', status: 'completed', items: [item] }])
  const native = toolNode(entries)
  const collapsed = render(native, false)
  assert.match(collapsed, /search_files · 本机查询正忙，请稍后重试。/)
  assert.doesNotMatch(collapsed, /An error occurred|structuredContent|燕云十六声/)
  const expanded = render(native, true)
  assert.match(expanded, /燕云十六声/)
  assert.match(expanded, /An error occurred invoking/)
  assert.match(expanded, /structuredContent/)
  assert.deepEqual(JSON.parse(native.data.root.content[0].text), result)
  assert.doesNotMatch(render(native, false, 'other'), /本机查询正忙/)
  const acp = status => toolNode(projectAcpEvents([{ kind: 'update', time: 1, update: {
    sessionUpdate: 'tool_call', toolCallId: 'id', title: 'search_files', rawInput: item.arguments, rawOutput: result, status,
  } }], 'idle', 'custom'))
  assert.match(render(acp('failed'), false, 'acp'), /search_files · 本机查询正忙，请稍后重试。/)
  assert.match(render(acp('failed'), true, 'acp'), /structuredContent/)
  assert.match(render(acp('completed'), false, 'acp'), /search_files · 燕云十六声/)
})

test('Grok 步数上限沿用原生停止标题与无障碍提示，普通中断和原生会话保持原样', t => {
  const previous = globalThis.__DSH_CODEX_WEB_MODE__
  globalThis.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: 'grok' }] }
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = previous })
  const process = { options: { key: 'turn-process' }, component: TurnProcessNodeView }
  let copy
  installPerformanceUsage({
    effect: install => install(), on: () => () => {},
    locale: { register: (_, labels) => { copy = labels.zh }, bind: () => key => copy[key] },
    slots: { entries: slot => slot === 'conversation.chat.node' ? [process] : [] },
  }, () => true)
  function render(id, interruptReason) {
    const log = [{ kind: 'prompt', time: 1, content: [{ type: 'text', text: 'hello' }] },
      { kind: 'done', time: 2, stopReason: 'cancelled', interruptReason }]
    const end = projectAcpEvents(log, 'idle', 'grok').at(-1).event
    const node = { data: { turn: 1 }, location: { kind: 'turn', turn: { status: 'closed', end } } }
    return renderToStaticMarkup(createElement(process.component, {
      ...process.inject(id), node, turnProcess: { foldable: false }, useProjection: () => undefined, t: key => zh[key],
    }))
  }
  assert.equal(render('grok:session', 'max_steps').match(/已停止（达到最大步数）/g)?.length, 2)
  assert.match(render('grok:session'), />已停止</)
  assert.match(render('native', 'max_steps'), />已停止</)
})

test('常驻覆盖 Codex 和 ACP 回复及工具结尾的轮次，保留 DSH 原生规则', () => {
  const tail = { options: { key: 'turn-tail' }, inject: () => ({}), component: TurnTailNodeView }
  let setting
  const ctx = {
    effect: install => install(), on: () => () => {},
    locale: { register() {}, bind: () => key => key },
    slots: {
      entries: name => name === 'conversation.chat.node' ? [tail] : [],
      inject: (_, install) => install(), register: options => { setting = options },
    },
  }
  const owns = id => id !== 'native'
  installReplyActions(ctx, owns)
  installPerformanceUsage(ctx, owns)
  assert.equal(setting.name, 'settings.codex.item')
  const { setAlwaysShow } = setting.inject()
  const blocks = [{ kind: 'text', text: '回答' }]
  const snapshot = {
    locations: { getTurn: () => ['reply'] }, timeline: { turnOrder: [1] },
    nodes: new Map([['reply', { kind: 'assistant-step', anchorSeq: 9, data: { blocks } }]]),
  }
  const node = { location: { kind: 'turn', turn: {} },
    data: { turn: 1, seq: 10, closing: { finalNode: { messageId: 'reply', seq: 9 }, blocks } } }
  const render = (sessionId = 'codex', mode = 'compact') => renderToStaticMarkup(createElement(tail.component, {
    ...tail.inject(sessionId), node, sessionId, t: key => key, useAccess: () => false,
    useChat: select => select(snapshot), usePerformanceUsage: select => select(mode), useProjection: () => undefined,
    renderSlot: name => name === 'conversation.chat.assistant-actions' ? '原有操作' : null,
  }))
  const latest = render()
  assert.match(latest, /data-actions-reveal="always".*原有操作/)
  snapshot.timeline.turnOrder.push(2)
  const previous = render()
  assert.match(previous, /data-actions-reveal="hover"/)
  setAlwaysShow(true)
  for (const mode of ['compact', 'detailed']) {
    assert.equal(render('codex', mode), latest)
    assert.equal(render('native', mode), previous)
    assert.equal(render('acp', mode), latest)
  }
  setAlwaysShow(false)
  assert.equal(render(), previous)
  snapshot.timeline.turnOrder.pop()
  assert.equal(render(), latest)
  snapshot.nodes.set('tool', { kind: 'tool-call', anchorSeq: 10 })
  snapshot.locations.getTurn = () => ['reply', 'tool']
  assert.match(render('acp'), /data-actions-reveal="hover"/)
  setAlwaysShow(true)
  assert.match(render('acp'), /data-actions-reveal="always".*原有操作/)
  assert.match(render('native'), /data-actions-reveal="hover"/)
  node.data.closing = null
  assert.equal(render(), '')
  assert.equal(render('acp'), '')
})

test('DSH 简洁与详细模式显示各自的读数，其他来源保留原生速度和轮尾', () => {
  const activity = { options: { id: 'activity' }, inject: () => ({}), component: ActivityPill }
  const usage = { options: { id: 'usage' }, inject: () => ({}), component: UsagePill }
  const tail = { options: { key: 'turn-tail' }, inject: () => ({}), component: TurnTailNodeView }
  const text = dict => (key, values) => dict[key].replace(/\{(\w+)\}/g, (_, name) => values[name])
  let copy
  installPerformanceUsage({
    effect: install => install(), on: () => () => {},
    locale: { register: (_, labels) => { copy = labels.zh }, bind: () => text(copy) },
    slots: { entries: slot => slot === 'conversation.composer.dock' ? [activity, usage] : [tail] },
  }, id => id === 'codex')
  const turn = { start: { data: { codexTurnId: 'answer' } } }
  const node = { location: { kind: 'turn', turn }, data: { turn: 1, seq: 10,
    closing: { finalNode: { messageId: 'reply', seq: 9 }, blocks: [{ kind: 'text', text: 'OK' }] } } }
  const tokenUsage = { uncachedInputTokens: 20, cacheReadTokens: 70, cacheWriteTokens: 10, outputTokens: 40, totalTokens: 140 }
  const projections = {
    tokenUsage, sessionStats: { turns: 1, steps: 1, decodeMs: 1000, decodeTokens: 99 },
    codexStats: updateCodexStats(undefined, { answer: { calls: 2, durationMs: 4000, ttftMs: 250, usage: tokenUsage } }),
  }
  const render = (entry, mode, id = 'codex', renderSlot = () => null) => renderToStaticMarkup(createElement(entry.component, {
    ...entry.inject(id), t: text({ ...common, ...zh }), node, renderSlot, useAccess: () => false,
    useChat: select => select({ legacy: { nodes: [] }, locations: { getTurn: () => [] }, timeline: { turnOrder: [1] } }),
    useProjection: (key, select = value => value) => select(projections[key]), usePerformanceUsage: select => select(mode),
  }))
  assert.match(render(activity, 'detailed'), /1 轮 · 2 次调用.*整轮 10 tok\/s/)
  assert.doesNotMatch(render(activity, 'detailed'), /效率诊断/)
  projections.codexCallDetails = new Map([['answer', [{ index: 0, usage: tokenUsage }]]])
  assert.match(render(activity, 'detailed'), /会话效率诊断/)
  assert.match(render(tail, 'detailed'), /本轮效率诊断/)
  projections.codexTurnEnvironments = new Map([['answer', { trigger: 'queue', cwd: '/work' }]])
  assert.match(render(tail, 'detailed'), /aria-label="本轮详情"/)
  assert.doesNotMatch(render(tail, 'compact') + render(tail, 'detailed', 'native'), /本轮详情/)
  projections.codexTurnEnvironments.clear()
  assert.doesNotMatch(render(activity, 'compact') + render(tail, 'compact'), /效率诊断/)
  assert.doesNotMatch(render(activity, 'detailed', 'native') + render(tail, 'detailed', 'native'), /效率诊断/)
  assert.match(render(usage, 'compact'), /缓存命中 70%/)
  assert.match(render(usage, 'detailed'), /140 tok/)
  assert.match(render(tail, 'detailed'), /首 Token 250毫秒.*整轮均速 10 tok\/s.*用量 140 tok/)
  projections.codexStats = updateCodexStats(projections.codexStats, {
    answer: { ...projections.codexStats.byTurn.get('answer'), weekly: 0.0369 },
  })
  for (const entry of [usage, tail]) {
    assert.match(render(entry, 'detailed'), /周额度≈0.037%/)
    assert.doesNotMatch(render(entry, 'compact') + render(entry, 'detailed', 'native'), /周额度/)
  }
  const previous = projections.codexStats
  projections.codexStats = updateCodexStats(previous, {
    answer: { ...previous.byTurn.get('answer'), inheritedUsage: tokenUsage },
  })
  projections.tokenUsage = Object.fromEntries(Object.entries(tokenUsage).map(([key, value]) => [key, value * 2]))
  assert.match(render(usage, 'detailed'), /280 tok.*周额度（本分支新增）≈0.037%/)
  assert.match(render(tail, 'detailed'), /用量 140 tok.*周额度≈0.037%/)
  assert.doesNotMatch(render(usage, 'compact') + render(tail, 'detailed'), /本分支新增/)
  const main = updateCodexStats(previous, { answer: { ...previous.byTurn.get('answer'), weekly: 0.09075 } })
  const child = { id: 'agent', name: '/root/check', turnId: 'answer', calls: 3, weekly: 0.40912,
    usage: { ...tokenUsage, uncachedInputTokens: 90, cacheReadTokens: 0, totalTokens: 140 }, models: ['gpt-6.3-astra'] }
  projections.codexStats = includeSubagentUsage(main, tokenUsage, [child])
  projections.tokenUsage = projections.codexStats.usage
  assert.match(render(activity, 'detailed'), /1 轮 · 5 次调用.*整轮 10 tok\/s/)
  assert.match(render(usage, 'compact'), /缓存命中 35%/)
  for (const entry of [usage, tail]) {
    assert.match(render(entry, 'detailed'), /280 tok.*周≈0\.500%（子代理 0\.409%）/)
    assert.doesNotMatch(render(entry, 'compact') + render(entry, 'detailed', 'native'), /子代理|周≈/)
  }
  assert.match(render(tail, 'detailed'), /整轮均速 10 tok\/s/)
  const details = renderToStaticMarkup(createElement(AgentUsageDetails, { stats: projections.codexStats,
    t: text({ ...common, ...zh }), label: text(copy), useProjection: (key, select) => select(projections[key]) }))
  assert.match(details, /周额度消耗.*当前 Agent.*≈0\.091% · 18\.2%.*\/root\/check.*≈0\.409% · 81\.8%/)
  projections.codexStats = includeSubagentUsage(main, tokenUsage, [{ ...child, weekly: undefined }])
  assert.match(render(usage, 'detailed'), /统计不完整/)
  assert.doesNotMatch(render(tail, 'detailed'), /周≈|周额度≈/)
  projections.codexStats = previous
  projections.tokenUsage = tokenUsage
  assert.doesNotMatch(render(tail, 'compact'), /首 Token|用量/)
  assert.match(render(activity, 'compact', 'native'), /99 tok\/s/)
  assert.doesNotMatch(render(tail, 'detailed', 'native'), /首 Token|用量/)
  node.location.turn = { start: { data: { codexTurnId: 'legacy' } }, end: { data: { codexDurationMs: 7200 } } }
  const legacy = render(tail, 'detailed')
  assert.match(legacy, /本轮耗时 7.2秒/)
  assert.doesNotMatch(legacy, /首 Token|用量|tok\/s/)

  // 没有最终回复的轮次由原生 turnTail 承载，其他插件的内容不能挤入统计行。
  node.data.closing = null
  node.location.turn = { start: { data: { codexTurnId: 'answer' } },
    end: { data: { reason: { kind: 'completed' }, codexDurationMs: 61559 } } }
  const withSibling = render(tail, 'detailed', 'codex', () => createElement('aside', {}, '其他内容'))
  assert.match(withSibling, /<aside>其他内容<\/aside><div class="message-actions">.*本轮耗时.*用量 140 tok.*本轮效率诊断.*<\/div>/)
  // 中断时 DSH 可以保留一段没有消息 ID 的回复，此时仍然没有 assistant-actions 插槽。
  node.data.closing = { finalNode: { seq: 9, interrupted: true }, blocks: [{ kind: 'text', text: '部分回复' }] }
  node.location.turn.end.data.reason.kind = 'aborted'
  const partial = render(tail, 'detailed')
  assert.match(partial, /本轮耗时.*用量 140 tok.*本轮效率诊断/)
  assert.equal(partial.match(/用量 140 tok/g).length, 1)
  node.data.closing = null
  node.location.turn.end.data.reason.kind = 'completed'
  projections.codexStats = undefined
  const compact = render(tail, 'detailed')
  assert.match(compact, /本轮效率诊断/)
  assert.doesNotMatch(compact, /本轮耗时/)
  projections.codexCallDetails.clear()
  assert.equal(render(tail, 'detailed'), '')
  node.location.turn.end.data.reason.kind = 'aborted'
  assert.match(render(tail, 'detailed'), /本轮耗时 1分2秒/)
})
