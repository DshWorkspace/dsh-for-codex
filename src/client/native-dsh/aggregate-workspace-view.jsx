import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconAgentPresetOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { cloneElement, createElement, isValidElement, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { filterWorkspaceRows, toggleWorkspaceAgent, workspaceSessionFilter } from './aggregate-workspace-filter.js'
import { preserveAbsentSessionOrder } from './aggregate-workspace-groups.js'
import { adaptChildren } from './element-tree.js'
import { SourceMark } from './source-brand.jsx'

const allAgents = 'aggregate/agents-all'
const sourceOption = 'aggregate/agent/'

function AgentViewOptions({ Native, native, sources, selection, setSelection, t }) {
  const menu = Native(native)
  if (!isValidElement(menu) || menu.type !== Menu) return menu
  const { items, selectedIds, onSelect } = menu.props
  const sourceIds = sources.map(source => source.id)
  return cloneElement(menu, {
    items: [...items,
      { type: 'separator', id: 'aggregate/agents-separator' },
      { type: 'label', id: 'aggregate/agents-label', text: t('agents') },
      { id: allAgents, label: t('allAgents'), icon: <IconAgentPresetOutlineRegular /> },
      ...sources.map(source => ({ id: sourceOption + source.id, label: source.name, icon: <SourceMark source={source} size={16} /> })),
    ],
    selectedIds: [...selectedIds,
      ...(selection === null ? [allAgents] : []),
      ...(selection ?? sourceIds).map(id => sourceOption + id),
    ],
    onSelect(id) {
      if (id === allAgents) setSelection(null)
      else if (id.startsWith(sourceOption)) setSelection(toggleWorkspaceAgent(selection, sourceIds, id.slice(sourceOption.length)))
      else onSelect(id)
    },
  })
}

function withFilteredSessionRows(element, includesSource, selection, workspaceTargets) {
  const { props } = element
  const { list, rowState, workspaces, sessionIds, ungroupedSessionIds, setSessionOrder } = props
  // 原生浏览器仍保存完整目录和顺序。把拖动后的可见成员放回完整排列中的原位置。
  const saveOrder = (account, order) => {
    const previous = sessionIds ?? workspaces.find(row => row.workspaceId === account)?.sessionIds ?? ungroupedSessionIds
    setSessionOrder(account, preserveAbsentSessionOrder(previous, order, new Set(order)))
  }
  const common = { setSessionOrder: saveOrder, animationResetKey: `${props.animationResetKey}/${JSON.stringify(selection)}` }
  if (sessionIds) {
    return cloneElement(element, { ...common, sessionIds: sessionIds.filter(workspaceSessionFilter(list, includesSource)) })
  }
  return cloneElement(element, {
    ...common,
    list: { ...list, ids: list.ids.filter(includesSource) },
    workspaces: filterWorkspaceRows(workspaces, list, includesSource, rowState, selection, workspaceTargets),
    ungroupedSessionIds: ungroupedSessionIds.filter(includesSource),
  })
}

function renderWorkspaceAgentFilter(tree, filter, sources, t, includesSource, useSearchSessions, workspaceTargets) {
  const selection = filter.getSnapshot()
  return adaptChildren(tree, element => {
    const { type: Native, props } = element
    if (typeof Native !== 'function') return element
    if (typeof props.onGroupPick === 'function' && typeof props.onArchivedFilterPick === 'function') {
      return <AgentViewOptions key={element.key} Native={Native} native={props} sources={sources} selection={selection}
        setSelection={value => filter.set(value)} t={t} />
    }
    if (selection === null) return element
    if (props.rowState && typeof props.setSessionOrder === 'function' && props.list) {
      return withFilteredSessionRows(element, includesSource, selection, workspaceTargets)
    }
    if (props.remote && typeof props.useSessions === 'function' && typeof props.onUnarchive === 'function') {
      const { remote } = props
      const items = remote.items.filter(item => includesSource(item.sessionId))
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

/** 复用原生浏览器，续接稳定目录偏好并在其列表子视图应用来源筛选。 */
export function withAggregateWorkspaceView(Native, combined, sources, t) {
  const { sessions, workspaces, workspaceAliases, workspaceTargets, manageWorkspace, sessionIdentity } = combined
  const filter = createSnapshotStore(null, { persist: { name: 'dsh.aggregate.workspace-agents.v1' } })
  return function AggregateWorkspaceBrowser(props) {
    const { actions, useStore } = props
    const snapshot = useSyncExternalStore(workspaces.list.subscribe, workspaces.list.getSnapshot)
    const selection = useSyncExternalStore(filter.subscribe, filter.getSnapshot)
    const view = useStore(state => state)
    const priorView = useRef(view)
    const targets = useRef(new WeakMap())
    const sourceIds = useMemo(() => selection === null ? undefined : new Set(selection), [selection])
    const includesSource = useCallback(id => sourceIds === undefined || sourceIds.has(sessionIdentity(id).sourceId), [sourceIds])
    const useSearchSessions = useCallback(select => {
      const list = props.useSessions(state => state)
      const visible = useMemo(() => ({ ...list, ids: list.ids.filter(includesSource) }), [list, includesSource])
      return select(visible)
    }, [props.useSessions, includesSource])
    const searchSessions = useCallback(async (query, signal) => {
      const result = await sessions.search(query, signal, { sourceIds, archivedFilter: view.archivedFilter })
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }, [sourceIds, view.archivedFilter])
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

    const browser = { ...props, actions: aggregateActions, searchSessions, useWorkspaceActionRequest }
    return typeof Native === 'function'
      ? renderWorkspaceAgentFilter(Native(browser), filter, sources, t, includesSource, useSearchSessions, workspaceTargets)
      : createElement(Native, browser)
  }
}
