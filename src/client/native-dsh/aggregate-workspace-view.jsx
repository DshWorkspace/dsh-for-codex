import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconAgentPresetOutlineRegular, IconCodeOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { cloneElement, createElement, isValidElement, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { toggleWorkspaceAgent, workspaceSessionFilter } from './aggregate-workspace-filter.js'
import { preserveAbsentSessionOrder } from './aggregate-workspace-groups.js'
import { adaptChildren } from './element-tree.js'
import { SourceMark } from './source-brand.jsx'

const allAgents = 'aggregate/agents-all'
const sourceOption = 'aggregate/agent/'
const execOption = 'codex/show-exec'

function SessionViewOptions({ Native, native, sources, selection, workspaceAgents, showExec, t }) {
  const menu = Native(native)
  if (!isValidElement(menu) || menu.type !== Menu) return menu
  const { items, selectedIds, onSelect } = menu.props
  const sourceIds = sources.map(source => source.id)
  return cloneElement(menu, {
    items: [
      ...items.flatMap(item => item.id === 'only-archived'
        ? [item, { id: execOption, label: t('showExec'), icon: <IconCodeOutlineRegular /> }] : [item]),
      ...(workspaceAgents ? [
        { type: 'separator', id: 'aggregate/agents-separator' },
        { type: 'label', id: 'aggregate/agents-label', text: t('agents') },
        { id: allAgents, label: t('allAgents'), icon: <IconAgentPresetOutlineRegular /> },
        ...sources.map(source => ({ id: sourceOption + source.id, label: source.name, icon: <SourceMark source={source} size={16} /> })),
      ] : []),
    ],
    selectedIds: [...selectedIds,
      ...(showExec.getSnapshot() ? [execOption] : []),
      ...(workspaceAgents && selection === null ? [allAgents] : []),
      ...(workspaceAgents ? (selection ?? sourceIds).map(id => sourceOption + id) : []),
    ],
    onSelect(id) {
      if (id === execOption) showExec.set(!showExec.getSnapshot())
      else if (id === allAgents) workspaceAgents.set(null)
      else if (id.startsWith(sourceOption)) workspaceAgents.set(toggleWorkspaceAgent(selection, sourceIds, id.slice(sourceOption.length)))
      else onSelect(id)
    },
  })
}

function withFilteredSessionRows(element, { includesSource, selection, filterRows, showExec }) {
  const { props } = element
  const { list, rowState, workspaces, sessionIds, ungroupedSessionIds, setSessionOrder } = props
  // 原生浏览器仍保存完整目录和顺序。把拖动后的可见成员放回完整排列中的原位置。
  const saveOrder = (account, order) => {
    const previous = sessionIds ?? workspaces.find(row => row.workspaceId === account)?.sessionIds ?? ungroupedSessionIds
    setSessionOrder(account, preserveAbsentSessionOrder(previous, order, new Set(order)))
  }
  const common = { setSessionOrder: saveOrder, animationResetKey: `${props.animationResetKey}/${JSON.stringify(selection)}/${showExec}` }
  if (sessionIds) {
    return cloneElement(element, { ...common, sessionIds: sessionIds.filter(workspaceSessionFilter(list, includesSource)) })
  }
  return cloneElement(element, {
    ...common,
    list: { ...list, ids: list.ids.filter(includesSource) },
    workspaces: filterRows(workspaces, list, rowState),
    ungroupedSessionIds: ungroupedSessionIds.filter(includesSource),
  })
}

function renderWorkspaceFilter(tree, filter, sources, t, workspaceAgents, showExec, useSearchSessions) {
  const { selection, includesSource } = filter
  return adaptChildren(tree, element => {
    const { type: Native, props } = element
    if (typeof Native !== 'function') return element
    if (typeof props.onGroupPick === 'function' && typeof props.onArchivedFilterPick === 'function') {
      return <SessionViewOptions key={element.key} Native={Native} native={props} sources={sources} selection={selection}
        workspaceAgents={workspaceAgents} showExec={showExec} t={t} />
    }
    if (filter.active && props.rowState && typeof props.setSessionOrder === 'function' && props.list) {
      return withFilteredSessionRows(element, filter)
    }
    if (props.remote && typeof props.useSessions === 'function' && typeof props.onUnarchive === 'function') {
      const { remote } = props
      const items = filter.active ? remote.items.filter(item => includesSource(item.sessionId)) : remote.items
      return cloneElement(element, { useSessions: useSearchSessions,
        // 筛选刚改变时，新查询尚未替换上一页，也要立即移除旧来源的内容命中。
        remote: items.length === remote.items.length ? remote : { ...remote, items, hasMore: false },
      })
    }
    return element
  })
}

/** 工作区拖动仅保存本浏览器的聚合顺序。 */
export function createAggregateWorkspaceOrder() {
  return createSnapshotStore([], { persist: { name: 'dsh.aggregate.workspace-order.v1' } })
}

/** 筛选只作用于浏览器子视图，原生导航保留当前打开的会话。 */
export function withWorkspaceFilters(Native, combined, sources, t, showExec) {
  const { sessions, workspaces: { sidebarFilter }, workspaceAgents } = combined ?? sources[0]
  return function FilteredWorkspaceBrowser(props) {
    const filter = useSyncExternalStore(sidebarFilter.subscribe, sidebarFilter.getSnapshot)
    const { active, sourceIds, includesSource } = filter
    const archivedFilter = props.useStore(state => state.archivedFilter ?? 'default')
    // 搜索结果会在切换筛选时保持挂载。始终使用同一组 Hook，只切换可见 ID。
    const useSearchSessions = useCallback(select => {
      const list = props.useSessions(state => state)
      const visible = useMemo(() => active ? { ...list, ids: list.ids.filter(includesSource) } : list, [list, active, includesSource])
      return select(visible)
    }, [props.useSessions, active, includesSource])
    const searchSessions = useCallback(async (query, signal) => {
      const result = await sessions.search(query, signal, combined ? { sourceIds, archivedFilter } : archivedFilter)
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }, [sourceIds, archivedFilter, filter.showExec])
    const browser = { ...props, searchSessions }
    return typeof Native === 'function'
      ? renderWorkspaceFilter(Native(browser), filter, sources, t, workspaceAgents, showExec, useSearchSessions)
      : createElement(Native, browser)
  }
}

/** 续接聚合目录的工作区操作、展开状态与顺序。 */
export function withAggregateWorkspaceView(Native, combined) {
  const { sessions, workspaces, workspaceAliases, manageWorkspace } = combined
  return function AggregateWorkspaceBrowser(props) {
    const { actions, useStore } = props
    const snapshot = useSyncExternalStore(workspaces.list.subscribe, workspaces.list.getSnapshot)
    const view = useStore(state => state)
    const priorView = useRef(view)
    const targets = useRef(new WeakMap())
    const useWorkspaceActionRequest = useCallback(select => props.useWorkspaceActionRequest(request => {
      if (request === null) return select(null)
      if (!targets.current.has(request)) {
        // 原生对话框打开后用这份固定的登记 ID 确认，组内其他来源的变化不会改写目标。
        const owner = manageWorkspace(request.workspaceId)
        targets.current.set(request, owner ? { ...request, workspaceId: owner.displayId } : null)
      }
      return select(targets.current.get(request))
    }), [props.useWorkspaceActionRequest, manageWorkspace])
    const aggregateActions = useMemo(() => ({
      ...actions,
      retainAccountKeys() {},
    }), [actions])

    useLayoutEffect(() => {
      const expansion = { ...view.groupExpansion }
      const order = { ...view.sessionOrderByAccount }
      const migratedOrders = {}
      const prior = priorView.current
      priorView.current = view
      if (view.orderBy === 'manual' && prior.orderBy === 'manual' && prior !== view) {
        const listed = new Set(sessions.list.getSnapshot().ids)
        for (const [key, previous] of Object.entries(prior.sessionOrderByAccount)) {
          const current = order[key] ?? []
          const merged = preserveAbsentSessionOrder(previous, current, listed)
          if (merged.length > current.length) migratedOrders[key] = order[key] = merged
        }
      }
      for (const [previousId, { group }] of workspaceAliases()) {
        const { workspaceId } = group.row
        if (previousId === workspaceId) continue
        if (expansion[workspaceId] === undefined && expansion[previousId] !== undefined) {
          expansion[workspaceId] = expansion[previousId]
          actions.setGroupExpanded(workspaceId, expansion[workspaceId])
        }
        const previousOrder = view.sessionOrderByAccount[previousId]
        if (!previousOrder || view.orderBy !== 'manual') continue
        const current = order[workspaceId] ?? []
        const merged = [...new Set([...current, ...previousOrder])]
        if (merged.length > current.length) migratedOrders[workspaceId] = order[workspaceId] = merged
      }
      if (Object.keys(migratedOrders).length) actions.syncSessionOrders(migratedOrders)
    }, [actions, snapshot, view, workspaceAliases])

    return Native({ ...props, actions: aggregateActions, useWorkspaceActionRequest })
  }
}
