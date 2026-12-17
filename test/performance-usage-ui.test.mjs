import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'
import { projectCodexTurns } from '../src/client/native-chat/events.js'
import { trajectoryCoordinates } from '../src/client/native-chat/trajectory.js'
import { updateCodexStats } from '../src/client/native-dsh/rollout-projection.js'

// 用实际 DSH 底栏与轮尾组件验证数据契约。仅替换依赖浏览器的基础控件。
const primitives = `
  export const Button = 'button', DisclosureRow = ({ title }) => title, IconInspectOutlineRegular = 'i', IconSparkleRegular = 'i'
  export const IconChevronLeftOutlineMedium = 'i', IconChevronRightOutlineRegular = 'i', IconInfoOutlineRegular = 'i'
  export const IconGaugeOutlineRegular = 'i', IconDatabaseOutlineRegular = 'i',
    IconBranchOutlineRegular = 'i', IconCheckOutlineRegular = 'i', IconCopyOutlineRegular = 'i'
  export const Tooltip = props => props.children, useDismissOnOutsidePointer = () => {}, useClipboardCopy = () => ({})
  export const HoverCard = Tooltip, ImageLightbox = () => null, MarkdownText = () => null,
    IconChevronDownOutlineRegular = 'i', SegmentedControl = () => null, Switch = () => null
`
const hook = registerHooks({
  resolve(specifier, context, next) {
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
    const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
    return { format: 'module', shortCircuit: true, source: code }
  },
})
const { installPerformanceUsage } = await import('../src/client/native-dsh/performance-usage.jsx')
const { installModelCalls } = await import('../src/client/native-dsh/model-calls.jsx')
const { installTurnViews } = await import('../src/client/native-dsh/turn-views.jsx')
const { StatsView } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/StatsView.tsx')
const { zh: stats } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/locales.ts')
const { foldEvent, stepMetrics } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-fold.ts')
const { aggregateTurn } = await import('@deepseek-ai/dsh-experimental-client-ui-stats/src/client/stats-aggregate.ts')
const { zh: conversation } = await import('@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts')
const { ActivityPill, UsagePill } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx')
const { TurnTailNodeView } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnTailNodeView.tsx')
const { zh } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/locale.ts')
const { zh: common } = await import('@deepseek-ai/dsh-client-locale/src/locales/zh.ts')
hook.deregister()

test('统计表与轨迹按同一窗口编号，补页只改变显示和无障碍标签', () => {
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
  const page = (id, options) => projectCodexTurns([{ id, status: 'completed', startedAt: 1,
    items: [{ id, type: 'agentMessage', text: '回答', completedAtMs: 2000 }] }], options)
  const newest = page('new')
  const { data: { turn }, seq } = newest[0].event
  const older = page('old', { beforeTurn: turn, beforeSeq: seq })
  const render = (pages, hasMore, id = 'codex:test') => {
    const coordinates = trajectoryCoordinates(pages.flat())
    snapshot = { hasMore, readCodexTrajectory: () => coordinates }
    const turns = pages.map(entries => {
      const step = stepMetrics(entries.reduce((state, { event }) => foldEvent(state, event), undefined))
      return aggregateTurn(step.turn, [step])
    })
    const html = renderToStaticMarkup(createElement(slot.component, {
      ...slot.inject(id), t: text(stats), useStats: read => read({ turns, stepCount: turns.length }),
      usePreferences: read => read({ mode: 'none', contextMode: 'latest' }), useProjection: () => undefined,
    }))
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
  assert.doesNotMatch(render(activity, 'compact') + render(tail, 'compact'), /效率诊断/)
  assert.doesNotMatch(render(activity, 'detailed', 'native') + render(tail, 'detailed', 'native'), /效率诊断/)
  assert.match(render(usage, 'compact'), /缓存命中 70%/)
  assert.match(render(usage, 'detailed'), /140 tok/)
  assert.match(render(tail, 'detailed'), /首 Token 250毫秒.*整轮均速 10 tok\/s.*用量 140 tok/)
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
