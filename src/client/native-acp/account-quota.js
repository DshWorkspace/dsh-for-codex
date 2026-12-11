import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { liveQuotaWindows, staleQuotaMs } from '../../shared/account-quota.js'
import { acpRequest } from './transport.js'

const retryDelay = 60_000

/** 额度读取独立于目录和消息订阅，只有挂载输入栏时才定期查询。 */
export function createAcpAccountQuota(agent, signal) {
  const store = createSnapshotStore(null)
  let pending

  async function read() {
    try {
      const snapshot = await acpRequest('quota', { agentId: agent.id }, signal)
      store.set(snapshot)
    } catch (error) {
      if (signal.aborted) return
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

  const refresh = () => pending ??= read()
  function watch() {
    let active = true
    let timer
    async function update() {
      await refresh()
      if (!active || signal.aborted) return
      const retryAt = store.getSnapshot()?.retryAt ?? Date.now() + retryDelay
      timer = setTimeout(update, Math.max(1_000, retryAt - Date.now()))
    }
    void update()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }

  return { id: agent.id, name: agent.name, store, refresh, watch }
}
