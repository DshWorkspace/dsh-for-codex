import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { acpAgentSource } from '../src/host/acp-configuration.mjs'

// 首帧还未执行连接副作用。让 React 服务端渲染直接读取当前选择和会话快照。
async function loadWeb() {
  const stubs = {
    '@deepseek-ai/dsh-client-store': 'export const createSnapshotStore = () => ({})',
    react: `export * from '${import.meta.resolve('react')}'
      export const useSyncExternalStore = (_, read) => read()`,
    '@deepseek-ai/dsh-client-ui-primitives': `export const Button = 'button', Modal = 'dialog', MenuSurface = 'div', Tooltip = 'span', DisclosureRow = 'div', IconGaugeOutlineRegular = 'svg', IconSparkleRegular = 'svg', UserMessageBubble = 'p',
      useClipboardCopy = null, BrandWordmark = null, FISH_LOGO_PATH = '', FISH_LOGO_VIEWBOX = {}, IconAgentPresetOutlineRegular = 'svg'`,
  }
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('.jsx') && stubs[specifier]) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]) }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
      if (url.endsWith('.svg')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(url)}` }
      const loader = /\.(jsx|ts)$/.exec(url)?.[1]
      if (!loader) return next(url, context)
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try { return await import('../src/client/native-acp/antigravity-web.jsx') } finally { hook.deregister() }
}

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
  assert.match(html, /role="status".*<img [^>]*src="[^"]*antigravity-icon\.svg".*正在打开 Antigravity…/s)
})
