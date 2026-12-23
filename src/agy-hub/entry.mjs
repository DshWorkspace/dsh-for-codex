import { randomBytes } from 'node:crypto'
import { serveHubProxy } from '../host/acp/antigravity-extension/hub-proxy.mjs'
import { listenLan } from './lan.mjs'
import { subscribeDirectory } from './subscriptions.mjs'

const secret = () => randomBytes(32).toString('base64url')
const prefix = '/_dsh/agy/'
const script = '<script type="module" src="/_dsh/agy/standalone.js"></script>'

/** 独立页没有 DSH 父窗口。启动凭据只用于换取官方入口和本次进程的只读订阅权限。 */
export async function serveStandalone(launch, port, paths, scriptBody, signal, warn) {
  const startKey = secret()
  const readKey = secret()
  let subscribe
  const assets = new Map([[prefix + 'standalone.js', scriptBody]])

  function local(req, res, entry, websocket) {
    const key = req.headers['x-agy-hub']
    if (key === undefined && (!req.url.startsWith(prefix) || assets.has(req.url))) return false
    if (websocket) {
      res.destroy()
      return true
    }
    res.setHeader('Cache-Control', 'no-store')
    const bootstrap = req.method === 'GET' && req.url === prefix + 'start'
    // Firefox 在 no-referrer 页面上会把同源 POST 的 Origin 置为 null。
    // 只允许同源引用启动页，凭据在 URL 片段中，不进入 Referer。
    res.setHeader('Referrer-Policy', bootstrap ? 'same-origin' : 'no-referrer')
    if (bootstrap) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      })
      res.end('<!doctype html><meta charset="utf-8"><title>agy-hub</title>' + script)
    } else if (req.method !== 'POST' || req.headers.origin !== entry.origin) {
      res.writeHead(403).end()
    } else if (req.url === prefix + 'start' && key === startKey) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ url: entry.href, key: paths ? readKey : undefined }))
    } else if (paths && req.url === prefix + 'directory' && key === readKey) {
      subscribe ??= subscribeDirectory(paths, signal, warn)
      subscribe(res)
    } else if (req.url === prefix + 'unsupported' && key === readKey) {
      warn('当前页面无法同步会话列表，已保留原生 Web UI。')
      res.writeHead(204).end()
    } else {
      res.writeHead(403).end()
    }
    return true
  }

  const entries = await serveHubProxy(launch, signal, {
    port, assets, script, local,
    listenLan: (entry, createListener) => listenLan(entry, createListener, signal, warn),
    chatPage: path => /^\/(?:c\/[\w-]+)?(?:\?|$)/.test(path),
  })
  return entries.map(url => new URL(prefix + 'start#' + startKey, url).href)
}
