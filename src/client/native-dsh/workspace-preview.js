import { cloneElement, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { observe } from './catalog.js'
import { adaptChildren } from './element-tree.js'
import { sessionActivity } from './aggregate-workspace-groups.js'

function ready(source) {
  const snapshot = source.workspaces.list.getSnapshot()
  if (source.id === 'codex' && !snapshot.workspaceCatalogReady) return false
  return snapshot.phase === 'ready' && snapshot.state === 'idle' && source.sessions.list.getSnapshot().phase === 'ready'
}

function project(items, archivedSessionIds, sources, combined, cache) {
  const readyIds = new Set(sources.filter(ready).map(source => source.id))
  const { byId } = (combined ?? sources[0]).sessions.list.getSnapshot()
  // 浏览器预览只记来源，不存会话 ID。exec 归属等可筛选的 Host 清单返回后再展示。
  const execIds = sources.find(source => source.id === 'codex')?.workspaces.execFilter?.getSnapshot().ids
  const archived = new Set(archivedSessionIds)
  return cache.update(items, readyIds, row => {
    const members = combined?.workspaceTargets(row.workspaceId)
    const activity = Object.create(null)
    const draftTimes = Object.create(null)
    if (members) {
      for (const member of members) if (member.registered) activity[member.sourceId] = { time: 0, registered: true }
    } else if (row.workspaceId.startsWith('project:')) activity.codex = { time: 0, registered: true }
    for (const id of row.sessionIds) {
      const summary = byId[id]
      if (!summary || summary.origin === 'side' || summary.origin === 'subagent' || execIds?.has(id)) continue
      const source = combined?.sessionIdentity(id).sourceId ?? 'codex'
      const hidden = archived.has(id)
      const time = sessionActivity(summary, hidden)
      if (summary.blank) {
        if (!hidden) draftTimes[source] = Math.max(draftTimes[source] ?? 0, time)
        continue
      }
      const facts = activity[source] ??= { time: 0 }
      facts[hidden ? 'archived' : 'active'] = true
      facts.time = Math.max(facts.time, time)
    }
    // 已有目录中的草稿可以来自其他来源。保留其筛选和排序信息，不单独缓存临时目录。
    if (!Object.keys(activity).length) return activity
    for (const [source, time] of Object.entries(draftTimes)) {
      const facts = activity[source] ??= { time: 0 }
      facts.draft = true
      facts.time = Math.max(facts.time, time)
    }
    return activity
  })
}

/** 只改动分组树。目录选择、搜索、会话恢复和写入都继续读取当前来源的真实清单。 */
function previewTree(element, rows) {
  const { workspaces, rowState, useContextMenu, useWorkspaceAccess, renderFactorySlot, insertWorkspaceBefore } = element.props
  if (!workspaces || !rowState || !insertWorkspaceBefore) return element
  const live = new Map(workspaces.map(row => [row.workspaceId, row]))
  const items = rows.flatMap(row => {
    const current = live.get(row.workspaceId)
    if (!current) return row.preview ? [row] : []
    // 保留原生已经排好的会话顺序及本地化显示名称。
    return row.previewActivity
      ? [{ ...current, previewActivity: row.previewActivity, lastSessionActivityAt: row.lastSessionActivityAt }] : [current]
  })
  const pending = new Set(items.filter(item => item.preview).map(item => item.workspaceId))
  const unavailable = target => target?.kind === 'workspace' && pending.has(target.value.workspaceId)
  return cloneElement(element, {
    workspaces: items,
    useWorkspaceAccess(id, action) {
      return useWorkspaceAccess(id, action) && !pending.has(id)
    },
    useContextMenu() {
      const menu = useContextMenu()
      return { ...menu, getTriggerProps(target, ...args) {
        return menu.getTriggerProps(unavailable(target) ? undefined : target, ...args)
      } }
    },
    renderFactorySlot(name, options, ...args) {
      return name === 'contextMenu.button' && unavailable(options.target) ? null : renderFactorySlot(name, options, ...args)
    },
    async insertWorkspaceBefore(id, before) {
      if (pending.has(id) || pending.has(before)) return false
      return insertWorkspaceBefore(id, before)
    },
  })
}

/** 源清单发生变化时才核对缓存，合并同一批更新的本地写入。 */
export function installWorkspacePreview(ctx, cache, sources, combined) {
  const list = (combined ?? sources[0]).workspaces.list
  const preview = createSnapshotStore(null)
  ctx.effect(() => {
    let timer
    function save() {
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      cache.save()
    }
    function update() {
      const snapshot = list.getSnapshot()
      const rows = project(snapshot.items, snapshot.archivedSessionIds, sources, combined, cache)
      preview.set(rows === snapshot.items ? null : rows)
      timer ??= setTimeout(save, 250)
    }
    // 只有预览关心来源的就绪切换。单独观察，避免重连让整个工作区树重新分组。
    const stops = sources.map(source => observe(source.sessions.list, state => state.phase).subscribe(update))
    stops.push(list.subscribe(update))
    update()
    window.addEventListener('pagehide', save)
    return () => {
      for (const stop of stops) stop()
      window.removeEventListener('pagehide', save)
      save()
    }
  })

  return Native => function WorkspacePreview(props) {
    const rows = useSyncExternalStore(preview.subscribe, preview.getSnapshot)
    const tree = Native(props)
    return rows ? adaptChildren(tree, element => previewTree(element, rows)) : tree
  }
}
