import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'

const componentUrl = new URL('../src/client/native-dsh/account-quota.jsx', import.meta.url)

async function loadQuotaSlot() {
  const primitives = 'export const Button = "button", MenuSurface = "div", Modal = "dialog", Tooltip = props => props.children'
  const styles = 'export default new Proxy({}, { get: (_, name) => name })'
  const module = source => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` })
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return module(primitives)
      if (specifier === './account-quota.module.css') return module(styles)
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url !== componentUrl.href) return next(url, context)
      const { code } = transformSync(readFileSync(componentUrl, 'utf8'), { loader: 'jsx', jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try {
    return await import(componentUrl)
  } finally {
    hook.deregister()
  }
}

test('同一插槽按会话显示独立的双周期、单周期和缺失额度', async () => {
  const { installAccountQuota } = await loadQuotaSlot()
  const source = (id, name, windows) => ({ id, name, store: {
    getSnapshot: () => ({ windows }), subscribe: () => () => {},
  } })
  const quota = {
    codex: source('codex', 'Codex', [
      { key: 'secondary', minutes: 10080, remaining: 73 },
      { key: 'primary', minutes: 300, remaining: 4 },
    ]),
    grok: source('grok', 'Grok', [
      { key: 'plan', minutes: 10080, remaining: 4 },
      { key: 'expired', minutes: 300, remaining: 92, resetsAt: 1 },
    ]),
    google: source('google', 'Antigravity', [
      { key: 'requests', group: 'Gemini', amount: 12, unit: 'requests' },
    ]),
    claude: source('claude', 'Claude Code', []),
  }
  let entry, Component, messages
  const ctx = {
    sessions: { binding: () => ({}) },
    locale: { register(_, copy) { messages = copy.zh } },
    slots: { register(options, component) { entry = options; Component = component },
      inject: (_, install) => install() },
    inject: (_, install) => install(ctx),
    effect: install => install(),
  }
  installAccountQuota(ctx, id => quota[id])
  const t = (key, args = {}) => messages[key].replace(/\{(.+?)\}/g, (_, field) => args[field])
  const render = id => renderToStaticMarkup(createElement(Component, { ...entry.inject(id), t }))
  const dual = render('codex')
  const arcs = [...dual.matchAll(/<path class="arc" d="([^"]+)"[^>]*stroke-dasharray="([^"]+)"/g)]
  assert.deepEqual(arcs.map(([, geometry, fill]) => [Number(geometry.split(' ')[2]), fill]), [[6, '4 100'], [8.34, '73 100']])
  assert.match(dual, /aria-label="Codex 账户额度，5 小时剩余 4%，7 天剩余 73%"/)
  const single = render('grok')
  assert.match(single, /<circle class="arc"[^>]*stroke-dasharray="40 100"/)
  assert.doesNotMatch(single, /<path|5 小时限额/)
  const amountOnly = render('google')
  assert.match(amountOnly, /Gemini · 订阅限额/)
  assert.match(amountOnly, /12 requests/)
  assert.doesNotMatch(amountOnly, /<progress|class="arc"/)
  assert.equal(render('claude'), '')
  assert.equal(render('native'), '')
})
