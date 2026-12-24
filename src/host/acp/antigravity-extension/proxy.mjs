import { serveHubProxy } from './hub-proxy.mjs'

// ACP 服务可跨插件重装继续运行。只保留安装路径，不能把页面脚本固定在进程启动时。
const assets = new Map(['page.js', 'composer.js', 'panel.js', 'usage.js'].map(file => [
  '/_dsh/agy/' + file, new URL(file, import.meta.url),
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
