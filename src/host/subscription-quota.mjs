import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { acpAgentBrand } from '../shared/acp-presets.js'
import { liveQuotaWindows, nextQuotaReset, staleQuotaMs } from '../shared/account-quota.js'
import { acpQuotaWindows, readSubscriptionQuota } from './subscription-quota-providers.mjs'

const refreshMs = 60_000
const emptyQuota = { windows: [], retryAt: null }

/** 额度随来源的启动配置隔离。页面离开时，共用中的查询仍可为其他页面完成。 */
export function createSubscriptionQuota(subprocess, ownerSignal, requestGrokBilling, readAcpQuota) {
  let state

  function configure(startup) {
    if (isDeepStrictEqual(state?.startup, startup)) return
    state?.owner.abort()
    const brand = startup?.connection === 'agent-host' ? 'grok' : acpAgentBrand(startup?.command)
    state = startup ? {
      startup, owner: new AbortController(), windows: [], retryAt: 0,
      // Grok 还可能需要启动后台服务，再由 CLI 查询账户。
      timeout: brand === 'grok' ? 15_000 : 8_000,
    } : undefined
  }

  function snapshot(record, now) {
    const staleUntil = record.stale ? record.updatedAt + staleQuotaMs : undefined
    const windows = staleUntil <= now ? [] : liveQuotaWindows(record.windows, now)
    return { windows, retryAt: record.retryAt,
      ...(windows.length > 0 && { updatedAt: record.updatedAt, staleUntil }) }
  }

  async function refresh(record) {
    const previous = record.windows
    const signal = AbortSignal.any([ownerSignal, record.owner.signal, AbortSignal.timeout(record.timeout)])
    const { promise, reject } = Promise.withResolvers()
    const listener = addAbortListener(signal, () => reject(signal.reason))
    try {
      const windows = await Promise.race([
        readSubscriptionQuota(subprocess, record.startup, signal, requestGrokBilling, readAcpQuota), promise,
      ])
      signal.throwIfAborted()
      // 查询期间可能已经收到了同一来源更新的 quota/status_update。
      if (record.windows === previous) {
        record.windows = windows
        record.updatedAt = Date.now()
        record.stale = false
      }
    } catch {
      // 瞬时错误可以使用旧读数，账户明确不可用时读取器会返回空快照。
      if (record.windows === previous) record.stale = record.windows.length > 0
    } finally {
      listener[Symbol.dispose]()
      record.pending = undefined
    }
    if (record !== state || ownerSignal.aborted) return emptyQuota
    const now = Date.now()
    record.retryAt = Math.min(now + refreshMs, nextQuotaReset(record.windows, now))
    return snapshot(record, now)
  }

  function read() {
    if (!state || ownerSignal.aborted) return emptyQuota
    const now = Date.now()
    if (state.pending) return state.pending
    if (now < state.retryAt) return snapshot(state, now)
    return state.pending = refresh(state)
  }

  function observe(status) {
    if (!state || ownerSignal.aborted || !Array.isArray(status?.pools)) return
    const windows = acpQuotaWindows(status)
    const now = Date.now()
    Object.assign(state, { windows, updatedAt: now, stale: false, retryAt: Math.min(now + refreshMs, nextQuotaReset(windows, now)) })
  }

  return { configure, read, observe }
}
