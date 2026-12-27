import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { liveQuotaWindows, staleQuotaMs } from '../../shared/account-quota.js'
import { acpRequest } from './transport.js'

const retryDelay = 60_000

/** 额度读取独立于目录和消息订阅，只有挂载输入栏时才定期查询。 */
export function createAcpAccountQuota(agent, signal, capabilities, web = false) {
  const store = createSnapshotStore(null)
  // OpenCode 可切换不同提供方，模型用量不能作为单一订阅的剩余额度。
  const provider = ['grok', 'claude', 'antigravity'].includes(agent.brand)
  const available = () => provider || Boolean(capabilities.getSnapshot()?.quota)
  let pending

  async function read() {
    try {
      const snapshot = await acpRequest('quota', { agentId: agent.id, ...(web && { web: '1' }) }, signal)
      if (available() && !signal.aborted) store.set(snapshot)
    } catch (error) {
      if (signal.aborted || !available()) return
      const previous = store.getSnapshot()
      const now = Date.now()
      const staleUntil = previous?.updatedAt + staleQuotaMs
      const unavailable = ['acp/http-403', 'acp/http-404'].includes(error.code)
      const windows = !unavailable && staleUntil > now ? liveQuotaWindows(previous.windows, now) : []
      store.set({ windows, retryAt: now + retryDelay,
        ...(windows.length > 0 && { updatedAt: previous.updatedAt, staleUntil }) })
    } finally {
      pending = undefined
    }
  }

  const refresh = () => available() ? pending ??= read() : undefined
  function watch() {
    let active
    let timer
    async function update() {
      await refresh()
      if (!active || signal.aborted) return
      const retryAt = store.getSnapshot()?.retryAt ?? Date.now() + retryDelay
      clearTimeout(timer)
      timer = setTimeout(update, Math.max(1_000, retryAt - Date.now()))
    }
    // 自定义命令的能力可能在输入栏挂载之后才到达。普通目录刷新不重启轮询。
    function sync() {
      const next = available()
      if (next === active) return
      active = next
      if (active) void update()
      else {
        clearTimeout(timer)
        store.set(null)
      }
    }
    const stop = provider ? undefined : capabilities.subscribe(sync)
    sync()
    return () => {
      stop?.()
      active = false
      clearTimeout(timer)
    }
  }

  return { id: agent.id, name: agent.name, store, refresh, watch }
}
