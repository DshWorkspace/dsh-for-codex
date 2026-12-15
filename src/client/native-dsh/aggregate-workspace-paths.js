import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { isAbsoluteWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { readWorkspacePathIdentities } from '../api.js'
import { readWorkspaceCache, writeWorkspaceCache } from './workspace-cache.js'

const freshMs = 60_000
const absolute = path => typeof path === 'string' && isAbsoluteWorkspacePath(path)

function storedPaths(key) {
  return Object.fromEntries(Object.entries(readWorkspaceCache(key) ?? {})
    .filter(([path, row]) => absolute(path) && absolute(row?.path) && Number.isFinite(row.checkedAt)))
}

function applyAliases(previous, confirmed) {
  let next = previous
  for (const [path, canonical] of confirmed) {
    const alias = canonical === path ? undefined : canonical
    if (previous[path] === alias) continue
    if (next === previous) next = { ...previous }
    if (alias === undefined) delete next[path]
    else next[path] = alias
  }
  return next
}

/** 目录列表应来自当前 Host。仅保留该来源已核对的真实目录别名，供页面重开恢复。 */
export function createAggregateWorkspacePaths(signal, workspaceStores, cacheKey) {
  const known = storedPaths(cacheKey)
  const aliases = createSnapshotStore(applyAliases({}, Object.entries(known).map(([path, row]) => [path, row.path])))
  if (signal.aborted) return aliases
  const pending = new Map()
  let visible = new Set()
  let lastCheck = 0
  let retry = false

  async function resolve(paths) {
    const controller = new AbortController()
    for (const path of paths) pending.set(path, controller)
    try {
      const identities = await readWorkspacePathIdentities(paths, controller.signal)
      if (controller.signal.aborted) return
      // null 表示已确认目标不是目录，回退到原路径；未返回的路径留待后续核对。
      const confirmed = paths.filter(path => visible.has(path) && pending.get(path) === controller
        && (identities[path] === null || absolute(identities[path]))).map(path => [path, identities[path] ?? path])
      if (!confirmed.length) return
      const stored = storedPaths(cacheKey)
      const checkedAt = Date.now()
      for (const [path, canonical] of confirmed) {
        known[path] = stored[path] = { path: canonical, checkedAt }
      }
      // 路径集合分批到达，保留其他批次和标签页的核对结果。
      writeWorkspaceCache(cacheKey, stored)
      const previous = aliases.getSnapshot()
      const next = applyAliases(previous, confirmed)
      if (next !== previous) aliases.set(next)
    } catch {
      if (!controller.signal.aborted) retry = true
    } finally {
      for (const path of paths) if (pending.get(path) === controller) pending.delete(path)
    }
  }

  function refresh() {
    const paths = new Set(workspaceStores.flatMap(store => store.getSnapshot().items.map(row => row.path)).filter(absolute))
    const now = Date.now()
    if (!retry && now - lastCheck < freshMs && paths.size === visible.size && [...paths].every(path => visible.has(path))) return
    retry = false
    lastCheck = now
    visible = paths
    const removed = new Set()
    for (const [path, controller] of pending) {
      if (!paths.has(path)) {
        removed.add(controller)
        pending.delete(path)
      }
    }
    // 同一请求内仍有在用路径时继续等待，不能因另一来源上线而重复提交整个列表。
    for (const active of pending.values()) removed.delete(active)
    for (const controller of removed) controller.abort()
    const missing = [...paths].filter(path => !pending.has(path) && (!known[path] || now - known[path].checkedAt >= freshMs))
    if (missing.length) void resolve(missing.sort())
  }

  const stops = workspaceStores.map(store => store.subscribe(refresh))
  signal.addEventListener('abort', () => {
    for (const controller of new Set(pending.values())) controller.abort()
    for (const stop of stops) stop()
  }, { once: true })
  refresh()
  return aliases
}
