import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { hubConfigDirectory } from './lan.mjs'

const failed = 'Telegram Link 更新失败，请检查插件配置和网络。'

/** Telegram Link 的网络请求不接受 AbortSignal。单次通知随 Hub 退出，避免连接阻塞关停。 */
export function notifyTelegramLink(url, port, signal, warn) {
  if (signal.aborted) return
  try {
    const plugin = join(hubConfigDirectory(), 'telegram-link')
    if (!lstatSync(plugin, { throwIfNoEntry: false })?.isSymbolicLink()) return
    const worker = new Worker(new URL(import.meta.url), { workerData: { plugin, url, port } })
    const stop = () => { void worker.terminate() }
    signal.addEventListener('abort', stop, { once: true })
    worker.once('message', warn)
    // 异常可能带有请求路径、Bot 凭据或消息正文，不能原样输出。
    worker.once('error', () => { if (!signal.aborted) warn(failed) })
    worker.once('exit', () => signal.removeEventListener('abort', stop))
    worker.unref()
  } catch {
    warn(failed)
  }
}

// 只传服务标识和本次启动链接。插件负责配置、消息格式和回执，返回可直接显示的提示。
async function updateLink(plugin, url, port) {
  const { notifyStartupLink } = await import(pathToFileURL(join(plugin, 'lib/index.js')).href)
  if (typeof notifyStartupLink !== 'function') {
    parentPort.postMessage('请更新 dsh-telegram-link 插件以支持启动链接通知。')
    return
  }
  const warning = await notifyStartupLink('agy-hub:' + port, url)
  if (warning) parentPort.postMessage(warning)
}

if (import.meta.main && !isMainThread) await updateLink(workerData.plugin, workerData.url, workerData.port)
