import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { acpAgentSource } from '../src/host/acp-configuration.mjs'
import { updateCodexStats } from '../src/client/native-dsh/rollout-projection.js'

// 首帧还未执行连接副作用。让 React 服务端渲染直接读取当前选择和会话快照。
async function loadWeb() {
  const stubs = {
    '@deepseek-ai/dsh-client-store': 'export const createSnapshotStore = () => ({})',
    react: `export * from '${import.meta.resolve('react')}'
      export const useSyncExternalStore = (_, read) => read()`,
    '@deepseek-ai/dsh-client-ui-primitives': `export const Button = 'button', Modal = 'dialog', MenuSurface = 'div', Tooltip = p => p.children, DisclosureRow = 'div', IconGaugeOutlineRegular = 'svg', IconSparkleRegular = 'svg', UserMessageBubble = 'p',
      IconDatabaseOutlineRegular = 'svg', IconInspectOutlineRegular = 'svg', IconInfoOutlineRegular = 'svg',
      IconChevronLeftOutlineMedium = 'svg', IconChevronRightOutlineRegular = 'svg', useDismissOnOutsidePointer = () => {},
      useClipboardCopy = null, BrandWordmark = null, FISH_LOGO_PATH = '', FISH_LOGO_VIEWBOX = {}, IconAgentPresetOutlineRegular = 'svg'`,
  }
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client') specifier = '@deepseek-ai/dsh-client-ui-primitives'
      if ((context.parentURL?.endsWith('.jsx') || specifier === '@deepseek-ai/dsh-client-ui-primitives') && stubs[specifier]) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]) }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
      if (url.endsWith('.svg')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(url)}` }
      const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
      if (!loader) return next(url, context)
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try {
    const web = await import('../src/client/native-acp/antigravity-web.jsx')
    const usage = await import('../src/client/native-acp/antigravity-extension/usage.jsx')
    const { zh } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/locale.ts')
    const { zh: common } = await import('@deepseek-ai/dsh-client-locale/src/locales/zh.ts')
    const { installPerformanceUsage } = await import('../src/client/native-dsh/performance-usage.jsx')
    let labels
    installPerformanceUsage({
      effect: mount => mount(), on: () => () => {}, slots: { entries: () => [] },
      locale: { register: (_, copy) => { labels = copy.zh }, bind: () => undefined },
    }, () => true)
    const text = dict => (key, values) => dict[key].replace(/\{(\w+)\}/g, (_, name) => values[name])
    return { ...web, ...usage, chat: text({ ...common, ...zh }), label: text(labels), t: text(usage.usageLabels.zh) }
  } finally { hook.deregister() }
}

test('agy 轮尾摘要与原生会话底栏使用实际计量，简洁模式隐藏明细，未校准时仍有 Token 和耗时', async () => {
  const { WebUsage, replyReadings, t, chat, label } = await loadWeb()
  const tokenUsage = { totalTokens: 140, cacheReadTokens: 70, cacheWriteTokens: 0, uncachedInputTokens: 30, outputTokens: 40 }
  const turn = { durationMs: 4000, calls: 1, usage: tokenUsage, replyStep: 0 }
  const stats = updateCodexStats(undefined, { 1: turn, 2: { durationMs: undefined, calls: 0 } })
  const calls = new Map([['1', [{ step: 0, time: 30, usage: tokenUsage, model: 'test' }]]])
  const data = { tokenUsage, acpCalls: calls, codexStats: stats }
  const quota = { windows: [{ key: 'g', minutes: 10080, remaining: 85 }] }
  assert.deepEqual(replyReadings(stats, calls, { t, chat, label, quota }), { steps: [0], readings: ['用量 140 tok · 4秒'] })
  quota.rates = [{ model: 'test', key: 'g', minutes: 10080, since: 10, rate: 0.001 }]
  assert.match(replyReadings(stats, calls, { t, chat, label, quota }).readings[0], /周额度 ≈0.234%/)
  const store = value => ({ subscribe: () => () => {}, getSnapshot: () => value })
  const render = (mode, current = null) => renderToStaticMarkup(createElement(WebUsage, {
    visit: { source: { accountQuota: { name: 'agy', store: store(current) } } }, performance: store(mode), t, chat, label,
    quotaText: key => key === 'dateLocale' ? 'zh-CN' : key,
    useProjection: (key, select = value => value) => select(data[key]),
  }))
  assert.match(render('detailed'), /2 轮 · 1 次调用.*10 tok\/s.*140 tok.*缓存命中 70%.*调用明细/)
  assert.match(render('compact'), /10 tok\/s.*缓存命中 70%/)
  assert.doesNotMatch(render('compact'), /调用明细|140 tok|1 次调用/)
  calls.get('1')[0].model = 'gemini-helium-high'
  assert.match(replyReadings(stats, calls, { t, chat, label }).readings[0], /API \$0\.0004/)
  assert.match(render('detailed'), /API \$0\.0004/)
  const rate = { ...quota.rates[0], model: 'gemini-helium-high', provisional: true, until: 50 }
  const provisional = { ...quota, rates: [rate] }
  assert.match(replyReadings(stats, calls, { t, chat, label, quota: provisional }).readings[0], /API \$0\.0004.*暂估.*0\.234%/)
  assert.match(render('detailed', provisional), /API \$0\.0004.*暂估.*0\.234%/)
  rate.provisional = false
  assert.match(render('detailed', provisional), /API \$0\.0004.*周额度 ≈0\.234%/)
  assert.doesNotMatch(render('detailed', provisional), /暂估/)
})

test('本机 agy 网页就绪前隐藏 iframe，显示来源图标和本地化加载提示', async () => {
  const { installAntigravityWeb } = await loadWeb()
  const main = { options: { key: 'conversation' }, component: () => null }
  const source = {
    ...acpAgentSource({ id: 'work', name: 'Work', command: 'agy', connection: 'web-ui' }), kind: 'acp',
    web: { info: () => ({ sessionId: 'one' }) }, sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
  }
  let labels
  const ctx = {
    effect: mount => mount(), inject: (_, install) => install(ctx), on() {},
    locale: { register: (_, copy) => { labels = copy }, bind: () => key => labels.zh[key] },
    slots: { entries: slot => slot === 'main' ? [main] : [], inject() {} },
    uiWorkspace: { selection: { getSnapshot: () => ({ sessionId: 'one' }) } },
  }
  installAntigravityWeb(ctx, { sessions: { acpSession: () => ({ source, raw: 'one' }) } }, [source])
  const html = renderToStaticMarkup(createElement(main.component))
  assert.match(html, /<iframe [^>]*hidden=""/)
  assert.match(html, /<\/iframe>.*data-composer-dock/)
  assert.match(html, /role="status".*<img [^>]*src="[^"]*antigravity-icon\.svg".*正在打开 Antigravity…/s)
})
