import { readFileSync } from 'node:fs'
import { serveHubProxy } from './hub-proxy.mjs'

// 扩展随独立服务装入。上游只能是服务自己启动的这个 Hub，浏览器不能选择转发地址。
const assets = new Map(['page.js', 'composer.js', 'panel.js'].map(file => [
  '/_dsh/agy/' + file, readFileSync(new URL(file, import.meta.url)),
]))
const script = '<script type="module" src="/_dsh/agy/page.js"></script>'

function chatPage(path) {
  const [pathname, query] = path.split('?', 2)
  const searchParams = new URLSearchParams(query)
  return /^\/(?:c\/[\w-]+)?$/.test(pathname) && searchParams.get('extensionView') === 'true'
    && searchParams.get('appName') === 'DSH'
}

export async function serveAntigravityExtension(url, signal) {
  const [entry] = await serveHubProxy(() => url, signal, { port: 0, assets, script, chatPage })
  return entry
}
