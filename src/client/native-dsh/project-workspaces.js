import { useCallback } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ICON_SYMBOLS, IconWorkspaceTreeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { workspaceProjectId } from '../workspaces.js'
import { renderArchiveSearch } from './archive-search.js'
import { renderArchiveOrder } from './archive-order.js'
import { codexDisplaySessionId, codexNativeWorkspaceId } from './codex-session-id.js'
import { withAggregateWorkspaceView, withWorkspaceFilters } from './aggregate-workspace-view.jsx'
import { withWorkspaceSourceMenu } from './harness-picker.jsx'
import { installWorkspacePreview } from './workspace-preview.js'
import { openWorkspaceCache, workspaceCacheKey } from './workspace-cache.js'

const sidebar = 'sidebar.workspaces'
const locale = 'codex.workspace'
const labels = {
  zh: {
    agents: 'Agents', allAgents: '全部', showExec: '显示 exec 会话',
    remove: '将移除项目「{name}」。会话历史和目录文件会保留，会话将按工作目录重新分组。',
    promote: '转为项目', promoting: '正在转换目录分组…', retry: '重试',
    moved: '已转为项目，迁移了 {count} 条会话。',
    partial: '已迁移 {moved} 条会话，{failed} 条失败。', failure: '无法转换目录分组。',
  },
  en: {
    agents: 'Agents', allAgents: 'All', showExec: 'Show exec sessions',
    remove: 'Remove project “{name}”. Session history and files are kept, and sessions are grouped by working directory.',
    promote: 'Convert to project', promoting: 'Converting the directory group…', retry: 'Retry',
    moved: 'Converted to a project and moved {count} conversations.',
    partial: 'Moved {moved} conversations. {failed} failed.', failure: 'Could not convert the directory group.',
  },
}
const projectActions = new Set(['workspace/rename', 'workspace/delete', 'workspace/insertBefore'])
const projectManagement = new Set(['workspace/rename', 'workspace/delete'])
const projectIcon = 'codex.workspace.project'

function installProjectIcons(ctx, aggregate) {
  ctx.effect(() => {
    // 原生行把文件夹写在首个图标位。使用 DSH 的独立 SVG 图稿，让蒙版继承原生颜色和悬停行为。
    const icon = ICON_SYMBOLS['dsw-icon-workspace-tree-outline-regular']
    const style = document.createElement('style')
    const prefix = aggregate ? codexDisplaySessionId('project:') : 'project:'
    const slot = `[data-row-key^="workspace:${prefix}"] > span:first-child`
    style.textContent = `${slot} > svg { display: none; }
      ${slot}::before { content: ''; width: 16px; height: 16px; background: currentColor;
        mask: url("data:image/svg+xml,${encodeURIComponent(icon)}") center / contain no-repeat; }`
    document.head.append(style)
    return () => style.remove()
  })
}

function installDirectoryPromotion(ctx, catalog, t, nativeWorkspaceId, codexMember) {
  ctx.inject(['contextMenus', 'remoteAccess'], scope => {
    const { contextMenus } = scope
    const pending = new Set()
    async function promote(cwd) {
      if (pending.has(cwd)) return
      pending.add(cwd)
      contextMenus.notify(t('promoting'))
      const retry = { label: t('retry'), run: () => promote(cwd), failureLabel: t('failure') }
      try {
        const { moved, failed } = await catalog.updateProject({ action: 'promote', cwd })
        if (failed.length) contextMenus.notify(t('partial', { moved: moved.length, failed: failed.length }), false, retry)
        else contextMenus.notify(t('moved', { count: moved.length }), true)
      } catch (error) {
        contextMenus.notify(error.message || t('failure'), false, retry)
      } finally {
        pending.delete(cwd)
      }
    }
    scope.slots.inject('contextMenu.icon', () => scope.slots.register({ name: 'contextMenu.icon', key: projectIcon }, IconWorkspaceTreeOutlineRegular))
    scope.effect(() => contextMenus.register({
      id: 'codex.promote-directory', target: 'workspace', order: 100,
      resolve({ workspaceId, path }) {
        if (!nativeWorkspaceId(workspaceId)?.startsWith('directory:')
          || !scope.remoteAccess.source('workspace', workspaceId, 'session/create').getSnapshot()) return []
        const cwd = codexMember?.(workspaceId)?.path ?? path
        return [{ id: 'promote', label: t('promote'), icon: { key: projectIcon }, disabled: pending.has(cwd), run: () => promote(cwd) }]
      },
    }))
  })
}

/** 只有 Codex 已登记的项目可以持久化改名、移除与顺序。 */
export function installProjectWorkspaces(ctx, catalog, aggregate = false, combined, sources, draftPicker) {
  const codexMember = combined && (id => combined.workspaceTargets(id).find(member => member.sourceId === 'codex' && !member.implicit))
  const nativeWorkspaceId = codexMember ? id => codexMember(id)?.nativeId : aggregate ? codexNativeWorkspaceId : id => id
  ctx.effect(() => ctx.locale.register(locale, labels))
  const translate = ctx.locale.bind(locale)
  installDirectoryPromotion(ctx, catalog, translate, nativeWorkspaceId, codexMember)
  installProjectIcons(ctx, aggregate)
  ctx.inject(['remoteAccess'], scope => scope.effect(() => {
    const access = scope.remoteAccess
    const source = access.source
    const unavailable = createSnapshotStore(false)
    const aggregateAccess = new Map()
    function projectAccess(kind, id, action) {
      if (kind === 'workspace' && combined?.workspaceTargets(id).length) {
        const key = JSON.stringify([id, action])
        if (!aggregateAccess.has(key)) {
          const owner = this
          const resolve = () => {
            const target = action === 'workspace/archiveAllSessions' ? combined.archiveWorkspaceTarget(id)
              : projectManagement.has(action) ? combined.manageWorkspace(id) : combined.workspaceIdentity(id)
            return target ? source.call(owner, kind, target.nativeId, action) : unavailable
          }
          aggregateAccess.set(key, {
            getSnapshot: () => resolve().getSnapshot(),
            subscribe(listener) {
              let current = resolve()
              let stop = current.subscribe(listener)
              const stopList = combined.workspaces.list.subscribe(() => {
                const next = resolve()
                if (current === next) return
                stop()
                current = next
                stop = next.subscribe(listener)
                listener()
              })
              return () => { stopList(); stop() }
            },
          })
        }
        return aggregateAccess.get(key)
      }
      if (kind === 'workspace' && action === 'workspace/archiveAllSessions') return unavailable
      const workspaceId = kind === 'workspace' && nativeWorkspaceId(id)
      if (workspaceId && projectActions.has(action) && !workspaceProjectId(workspaceId)) return unavailable
      return source.call(this, kind, id, action)
    }
    access.source = projectAccess
    return () => { if (access.source === projectAccess) access.source = source }
  }))

  const codexArchive = !aggregate || globalThis.__DSH_CODEX_WEB_MODE__?.standalone
  const cacheKey = workspaceCacheKey(globalThis.__DSH_CODEX_WEB_MODE__, 'workspaces')
  const cache = cacheKey && openWorkspaceCache(cacheKey, sources.map(source => source.id))
  const withPreview = cache ? installWorkspacePreview(ctx, cache, sources, combined) : browser => browser
  if (combined || codexArchive) ctx.effect(() => {
    let current
    let restore
    function sync() {
      const entry = ctx.slots.entries(sidebar).find(item => item.locale === 'workspace')
      if (entry === current) return
      restore?.()
      current = entry
      restore = undefined
      const Native = entry?.component
      if (!Native) return
      function CodexWorkspaceBrowser(props) {
        // DSH 将同一个翻译函数传给所有工作区行，切换会话时保持这个引用稳定。
        const t = useCallback((key, ...args) => key === 'delete.desc'
          ? translate('remove', ...args) : props.t(key, ...args), [props.t])
        return renderArchiveOrder(renderArchiveSearch(Native, { ...props, t }))
      }
      const browser = withPreview(codexArchive ? CodexWorkspaceBrowser : Native)
      const filtered = withWorkspaceFilters(browser, combined, sources, translate, catalog.showExec)
      const WorkspaceBrowser = combined
        ? withWorkspaceSourceMenu(withAggregateWorkspaceView(filtered, combined), draftPicker)
        : filtered
      entry.component = WorkspaceBrowser
      restore = () => { if (entry.component === WorkspaceBrowser) entry.component = Native }
    }
    const stop = ctx.on('slots/changed', name => { if (name === sidebar) sync() })
    sync()
    return () => { stop(); restore?.() }
  })
  return cache?.hasRows
}
