import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { hubConfigDirectory } from './lan.mjs'

const failed = 'Telegram Link 发送失败，请检查插件配置和网络。'

/** Telegram Link 的网络请求不接受 AbortSignal。单次通知随 Hub 退出，避免连接阻塞关停。 */
export function notifyTelegramLink(url, signal, warn) {
  if (signal.aborted) return
  try {
    const plugin = join(hubConfigDirectory(), 'telegram-link')
    if (!lstatSync(plugin, { throwIfNoEntry: false })?.isSymbolicLink()) return
    const worker = new Worker(new URL(import.meta.url), { workerData: { plugin, url } })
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

// 只加载插件的配置和 Bot 客户端，不挂载 DSH 启动流程，也不轮询发现新收件人。
async function sendLink(plugin, url) {
  const { loadSettings } = await import(pathToFileURL(join(plugin, 'lib/index.js')).href)
  const { botToken, chatId, proxy } = await loadSettings()
  if (!botToken || !/^[1-9]\d*$/.test(String(chatId))) {
    parentPort.postMessage('Telegram Link 缺少 Bot 凭据或固定私聊 ID，已跳过通知。')
    return
  }
  const { parseProxy, telegramApi } = await import(pathToFileURL(join(plugin, 'lib/telegram.js')).href)
  const heading = '🔗 agy-hub 已启动\n\n'
  const sent = await telegramApi({
    token: botToken, proxy: parseProxy(proxy), method: 'sendMessage',
    params: {
      chat_id: chatId,
      text: heading + url + '\n\n仅在本次运行期间有效，请勿转发。',
      // 显式指定完整点击目标，避免客户端猜测链接边界时截断 # 后的启动凭据。
      entities: [{ type: 'text_link', offset: heading.length, length: url.length, url }],
      link_preview_options: { is_disabled: true },
    },
  })
  if (!sent?.text?.includes(url) || String(sent.chat?.id) !== String(chatId)) {
    parentPort.postMessage('Telegram Link 未确认完整的局域网链接已送达，请检查目标私聊。')
  }
}

if (import.meta.main && !isMainThread) await sendLink(workerData.plugin, workerData.url)
