import { isDeepStrictEqual } from 'node:util'
import { subagentParentThreadId } from '../shared/codex-subagents.js'
import { combineUsage } from '../shared/token-usage.js'
import { weeklyCall, weeklyTurn } from '../shared/weekly-usage.js'
import { readDescendantThreads } from './catalog.mjs'
import { watchNativeFiles } from './history-watch.mjs'
import { createRolloutFacts } from './rollout-facts.mjs'
import { rolloutPaths } from './rollout-file.mjs'

/** 每个子代理按主轮次交付自身增量的汇总。祖先响应只参与去重，原生 ID 不随调用传给浏览器。 */
function summarize(owners, nested, children) {
  const seen = new Set()
  const local = new Set()
  const roots = new Map()
  for (const { id, rootTurnId, responseIds } of owners) {
    if (!id) continue
    local.add(id)
    if (rootTurnId) roots.set(rootTurnId, roots.has(rootTurnId) ? undefined : id)
    if (responseIds) for (const response of responseIds) seen.add(response)
  }
  const rows = []
  for (const { id, name, data } of children) {
    if (!data) {
      rows.push({ id, name, incomplete: true })
      continue
    }
    const groups = new Map()
    const { turns, usage } = data
    const rates = data.rates()
    let total
    function add(root, tokens, calls, model, weekly) {
      // 回退后主会话中已不存在的根轮次要排除。中间层可能有多轮属于同一根轮，只能计会话合计。
      if (!nested && root && !local.has(root)) return
      const turnId = local.has(root) ? root : roots.get(root)
      let row = groups.get(turnId)
      if (!row) {
        row = { id, name, turnId, calls: 0, models: [], weekly: 0 }
        groups.set(turnId, row)
      }
      row.calls += calls
      if (model && !row.models.includes(model)) row.models.push(model)
      row.usage = combineUsage(row.usage, tokens)
      if (!tokens) row.incomplete = true
      if (weekly == null) delete row.weekly
      else if (row.weekly != null) row.weekly += weekly
    }
    for (const turn of turns) {
      const { stats, modelCalls } = turn
      if (!stats) continue
      total = combineUsage(total, stats.usage)
      if (stats.inheritedUsage) total = combineUsage(total, stats.inheritedUsage)
      if (!modelCalls?.length) {
        if (stats.usage?.totalTokens) add(turn.rootTurnId, stats.usage, stats.calls, turn.environment?.model)
        continue
      }
      const verified = weeklyTurn(stats, modelCalls, rates) != null
      for (const call of modelCalls) {
        if (seen.has(call.responseId)) continue
        seen.add(call.responseId)
        add(call.rootTurnId, call.usage, 1, call.model ?? call.turnModel, verified ? weeklyCall(call, rates) : undefined)
      }
    }
    if (usage && (total?.totalTokens !== usage.totalTokens || total.cacheReadTokens !== usage.cacheReadTokens
      || total.outputTokens !== usage.outputTokens)) rows.push({ id, name, incomplete: true })
    rows.push(...groups.values())
  }
  return rows
}

/** 仅跟随当前会话的后代。目录刷新与文件追加分开，读取期间的新变化留给下一批。 */
export function watchSubagentUsage(request, thread, owner, signal, readRates, publish) {
  const children = new Map()
  const dirty = new Set()
  let previous = []
  let catalog = true
  let reading = false
  let timer
  let changed = false

  function schedule() {
    changed = true
    if (reading || timer || signal.aborted) return
    timer = setTimeout(refresh, 120)
  }

  function discover() {
    catalog = true
    schedule()
  }

  function updateCatalog(threads) {
    const paths = new Map(threads.map(child => [child.id, child.path]))
    for (const [id, child] of children) {
      if (paths.has(id) && child.path === paths.get(id)) continue
      child.watch.abort()
      children.delete(id)
      dirty.delete(id)
    }
    for (const child of threads) {
      const { id, path } = child
      if (id === thread.id) continue
      const existing = children.get(id)
      if (existing) {
        if (existing.reader && !existing.data) dirty.add(id)
        continue
      }
      const watch = new AbortController()
      const name = child.source?.subAgent?.thread_spawn?.agent_path || child.agentNickname || child.name || id
      const reader = createRolloutFacts(path, signal, id, null, false, readRates, true)
      children.set(id, { id, name, path, reader, watch })
      if (reader) {
        watchNativeFiles(rolloutPaths(path), () => { dirty.add(id); schedule() }, watch.signal, discover)
        dirty.add(id)
      }
    }
  }

  function report(rows) {
    if (signal.aborted || isDeepStrictEqual(rows, previous)) return
    previous = rows
    publish(rows)
  }

  async function refresh() {
    timer = undefined
    reading = true
    changed = false
    try {
      if (catalog) {
        catalog = false
        const threads = await readDescendantThreads(request, thread.id)
        if (signal.aborted) return
        updateCatalog(threads)
      }
      // 逐文件流式读取，避免几十个长会话同时解压、争用首屏和正文读取。
      for (const id of [...dirty]) {
        if (signal.aborted) return
        dirty.delete(id)
        const child = children.get(id)
        child.data = await child.reader.read()
      }
      report(children.size ? summarize(owner.usageOwners(), subagentParentThreadId(thread), children.values()) : [])
    } catch {
      // 子代理目录失败不影响主线程订阅。下次原生变更时再核对。
      catalog = true
      report([{ incomplete: true }])
    } finally {
      reading = false
      if (changed) schedule()
    }
  }
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    for (const child of children.values()) child.watch.abort()
  }, { once: true })
  void refresh()
  return {
    update() { if (children.size || catalog) schedule() },
    notify({ method, params }) {
      const id = params?.threadId ?? params?.thread?.id
      const parent = subagentParentThreadId(params?.thread)
      if (method === 'thread/started' && (parent === thread.id || children.has(parent))) discover()
      // 部分版本首次只广播 active，尚无可用的父子摘要。
      if (method === 'thread/status/changed' && params.status?.type === 'active' && !children.get(id)?.data) discover()
      if (children.has(id) && ['thread/reverted', 'thread/deleted', 'thread/archived', 'thread/unarchived'].includes(method)) discover()
    },
  }
}
