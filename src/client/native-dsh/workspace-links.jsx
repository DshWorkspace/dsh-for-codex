import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { isHiddenEntry } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/search-rules.ts'
import { childPath } from '@deepseek-ai/dsh-client-ui-sidebar-files/src/client/store.ts'
import { isAbsoluteWorkspacePath, relativizeToCwd, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { useEffect, useRef } from 'react'
import { readWorkspacePathIdentities } from '../api.js'
import { useHistoryViewport } from './history-viewport.js'
import { adaptSlot } from './slot-adapter.js'

const filesSlot = 'sidebar.right.pane.tab'
const filesEntry = '@deepseek-ai/dsh-client-ui-sidebar-files'

function DirectoryReveal({ useTabInfo, useStore, useSearchPreferences, setSearchPreferences, setQuery, toggle, page }) {
  const { panel, tab } = useTabInfo()
  const { revision, params } = tab.navigation
  const directory = params?.directoryPath
  const state = useStore(store => typeof directory === 'string' ? store.byPane[panel.id] : undefined)
  const showHidden = useSearchPreferences(state?.tree?.root ?? '')?.showHidden === true
  const revealed = useRef()

  useEffect(() => {
    const tree = state?.tree
    if (!tab.visible || !tree || typeof directory !== 'string' || revealed.current === revision) return
    if (state.query.trim()) {
      setQuery(panel.id, tree.root, '')
      return
    }
    const names = directory ? directory.split('/') : []
    if (!showHidden && names.some(name => isHiddenEntry({ name }))) {
      setSearchPreferences(tree.root, { showHidden: true })
      return
    }

    // 使用宿主返回的工作区相对路径。每次只展开一个已列出的层级，下一层由原生树加载。
    let parent = tree.root
    for (const name of names) {
      const level = tree.levels[parent]
      if (level?.kind !== 'ready' || !level.level.entries.some(entry => entry.type === 'directory' && entry.name === name)) return
      const path = childPath(parent, name)
      if (!tree.expanded.includes(path)) {
        toggle(panel.id, parent, path, tree.expanded)
        return
      }
      parent = path
    }
    revealed.current = revision
    const row = directory && page.current?.querySelector(`[data-files-entry="directory"][data-files-path="${CSS.escape(parent)}"]`)
    if (row) row.querySelector('button')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [directory, page, panel.id, revision, setQuery, setSearchPreferences, showHidden, state, tab.visible, toggle])

  return null
}

/** 以会话工作目录的拼写重新构造 Host 已核对的绝对目录路径。 */
async function directoryAliasWithin(cwd, path, signal) {
  if (!cwd || !isAbsoluteWorkspacePath(path)) return
  // WSL 挂载盘可能保留路径传入时的大小写。用实际目录身份核对，避免把大小写敏感的同名目录混在一起。
  const identities = await readWorkspacePathIdentities([cwd, path], signal).catch(() => undefined)
  const root = identities?.[cwd]
  const target = identities?.[path]
  if (signal.aborted || !root || !target) return
  if (root === target) return cwd
  const relative = relativizeToCwd(target, root)
  // 重试仍携带绝对目标，避免会话切换目录时把旧链接套用到新目录。
  if (relative !== target) return resolveWorkspacePath(cwd, relative)
}

/** 复用 DSH 的链接解析和工作区目录权限，目录请求交给会话自己的 Files 页。 */
export function installWorkspaceLinks(ctx, ownsSession = () => true) {
  ctx.inject(['sessions', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles'], scope => {
    let pending
    scope.effect(() => () => pending?.abort())

    adaptSlot(scope, 'conversation.view', entry => entry.options.id === 'chat', (inject, Native) => ({
      inject(sessionId, ...args) {
        const chat = inject(sessionId, ...args)
        if (!ownsSession(sessionId)) return chat
        const session = scope.sessions.binding(sessionId)?.session
        return {
          ...chat,
          historySession: typeof session?.attachHistoryView === 'function' && typeof session.startEarlier === 'function' ? session : undefined,
          async openFile(path, options) {
            pending?.abort()
            const request = new AbortController()
            pending = request
            const { sidebarRight, sidebarRightTabs, remote } = scope
            try {
              const resolved = chat.resolveFilePath(path)
              let listing = sidebarRightTabs.get('files') && await remote.workspaceFiles.list(sessionId, resolved, request.signal)
              if (listing?.error?.code === 'workspace-file/outside-workspace' && !request.signal.aborted) {
                const alias = await directoryAliasWithin(sessionDirectory(scope.sessions, sessionId), resolved, request.signal)
                if (alias !== undefined) listing = await remote.workspaceFiles.list(sessionId, alias, request.signal)
              }
              // 目录探测已区分文件和缺失路径。没有 Files 页时才为带回退的链接单独查询。
              const checked = listing ?? (options?.onMissing && await remote.workspaceFiles.stat(sessionId, resolved, request.signal))
              if (request.signal.aborted || sidebarRight.mounted.getSnapshot() !== sessionId) return
              if (options?.onMissing && checked?.error?.code === 'workspace-file/not-found') return options.onMissing()
              if (listing?.ok) sidebarRight.openTab('files', { params: { directoryPath: listing.value.path } })
              else await chat.openFile(path, options)
            } finally {
              if (pending === request) pending = undefined
            }
          },
        }
      },
      component: function ChatWithHistory({ historySession, ...props }) {
        const occurrence = useHistoryViewport(historySession, props.chatScroll)
        if (!historySession) return <Native {...props} />
        return <div {...occurrence} style={{ display: 'contents' }} data-codex-history-view="">
          <Native {...props} />
        </div>
      },
    }))

    adaptSlot(scope, filesSlot, entry => entry.options.key === filesEntry, (inject, Native) => ({
      inject,
      component: function FilesWithDirectoryLink(props) {
        const page = useRef(null)
        return <div ref={page} style={{ display: 'contents' }}>
          <Native {...props} />
          <DirectoryReveal {...props} page={page} />
        </div>
      },
    }))
  })
}
