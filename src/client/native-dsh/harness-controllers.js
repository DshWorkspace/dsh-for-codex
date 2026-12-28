import { combineSnapshots } from './combine-snapshots.js'
import { searchSource, streamHarnessSearch } from './session-search.js'
import { workspaceSidebarFilter } from './aggregate-workspace-filter.js'
import { codexFileScopePrefix, standaloneExternalWorkspacePrefix } from '../../shared/dual-web-entry.js'
import { aggregateDirectoryWorkspaceId, projectAggregateWorkspaceGroups } from './aggregate-workspace-groups.js'
import { reuseOrder, reuseWorkspace } from '../workspaces.js'

const nativeSource = 'dsh'
const noPaths = { getSnapshot: () => undefined, subscribe: () => () => {} }

/** 各来源与聚合层都通过自己的 retain 取得绑定，等待或操作失败也只释放这次引用。 */
export async function usingSession(target, options, operation) {
  const reference = this.retain(target, options)
  try {
    await reference.ready
    options.signal?.throwIfAborted()
    return await operation(reference)
  } finally {
    reference.release()
  }
}

function sourcePrefix(sourceId) {
  return sourceId === 'codex' ? codexFileScopePrefix : `${sourceId}:`
}

/** 只有外部来源需要展示前缀，后端调用仍使用来源自己的 ID。 */
export function harnessSessionId(sourceId, nativeId, baseId = nativeSource) {
  return sourceId === baseId ? nativeId : sourcePrefix(sourceId) + nativeId
}

/** 复用原生新建会话的 preset 选择通道，来源选择不写入后端。 */
export function harnessPresetId(sourceId) {
  return `harness:${sourceId}`
}

function indexWorkspaceGroups(groups) {
  const index = new Map(groups.map(group => [group.row.workspaceId, { group }]))
  for (const group of groups) {
    const canonical = aggregateDirectoryWorkspaceId(group.row.path)
    for (const member of group.members) {
      if (!index.has(member.displayId)) index.set(member.displayId, { group, member })
      if (group.row.workspaceId !== canonical) continue
      const alias = aggregateDirectoryWorkspaceId(member.path)
      if (alias && !index.has(alias)) {
        index.set(alias, { group })
        // 同一目录完成核对后，侧栏插件可以将临时路径上的置顶迁到当前行。
        ;(group.row.workspaceAliases ??= []).push(alias)
      }
    }
  }
  return index
}

function workspaceOrderWithNewRows(saved, defaults, index) {
  return [...new Set([...saved.map(id => index.get(id)?.group.row.workspaceId ?? id), ...defaults])]
}

function projectAddress(address, sessionId) {
  return address && { ...address, parentSessionId: sessionId(address.parentSessionId), childSessionId: sessionId(address.childSessionId) }
}

function projectList(snapshot, { id: sourceId, sessionId, summaries }) {
  const byId = {}
  for (const [id, row] of Object.entries(snapshot.byId)) {
    if (!summaries.has(row)) summaries.set(row, {
      ...row, id: sessionId(row.id),
      ...(row.parentId !== undefined && { parentId: sessionId(row.parentId) }),
      // 只有 DSH 复用或恢复草稿时需要来源预设。正式会话的预设会被原生标题栏直接展示。
      ...(row.blank && { projectionValues: { ...row.projectionValues, agentPreset: harnessPresetId(sourceId) } }),
    })
    byId[sessionId(id)] = summaries.get(row)
  }
  const projectionsBySession = Object.fromEntries(Object.entries(snapshot.projectionsBySession).map(([id, projection]) => {
    const catalog = projection.values.subagentCatalog
    return [sessionId(id), catalog ? { ...projection, values: {
      ...projection.values, subagentCatalog: catalog.map(row => ({ ...row, id: sessionId(row.id) })),
    } } : projection]
  }))
  return { ids: snapshot.ids.map(sessionId), byId, projectionsBySession }
}

/** 工作区只依赖成员归属、草稿和活动时间。行首图标、选中和标题单独跟随会话列表。 */
function sameWorkspaceSummary(a, b) {
  return a === b || (a && b && a.cwd === b.cwd && a.workspaceId === b.workspaceId && a.parentId === b.parentId
    && a.origin === b.origin && a.blank === b.blank && a.updatedAt === b.updatedAt)
}

// 环境流可早于工作区行更新主目录。创建和复用草稿也必须读同一份目录。
function workspaceRows({ list, environments }) {
  if (!environments) return list
  return combineSnapshots([list, environments], ([snapshot, saved]) => {
    if (!saved.length) return snapshot
    const resources = new Map(saved.map(row => [row.environmentId, row.resources]))
    const items = snapshot.items.map(row => {
      const folders = resources.get(row.defaultEnvironmentId)
      if (!folders?.length) return row
      return { ...row, path: folders[0].path, ...(folders.length > 1 && { roots: folders.map(dir => dir.path) }) }
    })
    return { ...snapshot, items }
  })
}

function projectWorkspace(workspace, sessionId, showWorkspaceId = sessionId) {
  if (workspace?.workspaceId === undefined) return workspace
  const workspaceId = showWorkspaceId(workspace.workspaceId)
  return workspaceId === workspace.workspaceId ? workspace : { ...workspace, workspaceId, sessionIds: workspace.sessionIds.map(sessionId) }
}

function projectSession(session, sessionId) {
  const methods = new WeakMap()
  const snapshot = combineSnapshots([session], ([value]) => ({
    ...value, sessionId: sessionId(value.sessionId),
    ...(value.forkedFromId && { forkedFromId: sessionId(value.forkedFromId) }),
    ...(value.subagent && { subagent: { ...value.subagent, address: projectAddress(value.subagent.address, sessionId) } }),
  }))
  // 保留来源对象作为方法接收者。原生动作、事件流和内部状态继续使用原 ID。
  return new Proxy({}, {
    get(_, key) {
      if (key === 'sessionId') return sessionId(session.sessionId)
      if (key === 'getSnapshot') return snapshot.getSnapshot
      const member = Reflect.get(session, key)
      if (typeof member !== 'function') return member
      if (!methods.has(member)) methods.set(member, member.bind(session))
      return methods.get(member)
    },
  })
}

function projectBindings(sourceId, baseId) {
  const sessionId = id => harnessSessionId(sourceId, id, baseId)
  const known = new WeakMap()
  return binding => {
    if (!binding || sourceId === baseId) return binding
    if (!known.has(binding)) known.set(binding, {
      ...binding, sessionId: sessionId(binding.sessionId), session: projectSession(binding.session, sessionId),
    })
    return known.get(binding)
  }
}

/** 给 DSH 界面提供一个目录和导航契约，引用和写操作由各来源自己持有。 */
export function createHarnessControllers(sources, restore, baseId,
  { paths = noPaths, workspaceOrder: order, workspaceAgents, namespaceBase = false }) {
  baseId ??= nativeSource
  const rawBase = namespaceBase ? null : baseId
  const owners = new Map(sources.map(source => [source.id, { ...source,
    summaries: new WeakMap(),
    workspaceRows: workspaceRows(source.workspaces),
    sessionId: id => harnessSessionId(source.id, id, rawBase),
    workspaceId: id => baseId === 'codex' && source.id !== baseId
      ? standaloneExternalWorkspacePrefix + harnessSessionId(source.id, id, rawBase) : harnessSessionId(source.id, id, rawBase),
    projectBinding: projectBindings(source.id, rawBase),
  }]))
  const native = owners.get(baseId)
  const external = [...owners.values()].filter(source => source.id !== baseId)
  const all = [native, ...external]
  const namespaced = namespaceBase ? all : external
  const presets = new Map(all.map(source => [harnessPresetId(source.id), source]))

  function sessionIdentity(id) {
    const source = typeof id === 'string' && namespaced.find(source => id.startsWith(sourcePrefix(source.id)))
    return source ? { sourceId: source.id, nativeId: id.slice(sourcePrefix(source.id).length) }
      : { sourceId: baseId, nativeId: id }
  }

  function legacyWorkspaceIdentity(id) {
    if (baseId !== 'codex') return sessionIdentity(id)
    // 极简版的原生工作区使用 project: 和 directory:。ACP 可能沿用同名来源 ID。
    if (typeof id === 'string' && id.startsWith(standaloneExternalWorkspacePrefix)) {
      const source = sessionIdentity(id.slice(standaloneExternalWorkspacePrefix.length))
      if (source.sourceId !== baseId) return source
    }
    return { sourceId: baseId, nativeId: id }
  }

  function workspaceIdentity(id) {
    const entry = workspaceProjection.getSnapshot().index.get(id)
    const workspace = entry?.member ?? entry?.group.primary
    return workspace ? { sourceId: workspace.sourceId, nativeId: workspace.nativeId } : legacyWorkspaceIdentity(id)
  }

  function own(id, identity = sessionIdentity) {
    const { sourceId, nativeId } = identity(id)
    return [owners.get(sourceId), nativeId]
  }

  function scopeOwner(scope) {
    for (const source of all) {
      const id = source.sessions.scopeOf(scope)
      if (id !== undefined) return [source, id]
    }
    return []
  }

  const sessionStores = all.map(source => source.sessions.list)
  if (restore) sessionStores.push(restore)
  // 极简入口的 Codex 连接可独立离线，已有的 ACP 会话仍可使用原生导航。
  const phaseOf = (base, others) => baseId === 'codex' && others.some(snapshot => snapshot.phase === 'ready')
    ? 'ready' : base.phase
  const sessionList = combineSnapshots([...sessionStores, paths], ([dsh, ...other], previous) => {
    const aliases = other.pop() ?? {}
    const ready = restore ? other.pop() : true
    const projected = other.map((snapshot, index) => projectList(snapshot, external[index]))
    const snapshots = [namespaceBase ? projectList(dsh, native) : dsh, ...projected]
    const byId = Object.assign({}, ...snapshots.map(snapshot => snapshot.byId))
    for (const [id, row] of Object.entries(byId)) {
      const cwd = row.blank && (Object.hasOwn(aliases, row.cwd) ? aliases[row.cwd] : row.workspacePath)
      // 原生恢复以工作区路径核对草稿。来源的文件与工作树操作仍需要它原本的路径。
      if (cwd && cwd !== row.cwd) byId[id] = { ...row, cwd, nativeCwd: row.cwd }
    }
    return { ...dsh, phase: ready ? phaseOf(dsh, other) : 'pending',
      ids: reuseOrder(previous?.ids, snapshots.flatMap(snapshot => snapshot.ids)),
      byId,
      projectionsBySession: Object.assign({}, ...snapshots.map(snapshot => snapshot.projectionsBySession)),
    }
  })

  const workspaceStores = all.map(source => source.workspaceRows)
  const sessionSummaries = all.map(({ sessions: { list } }) => {
    let summary
    let previous
    return {
      subscribe: listener => list.subscribe(listener),
      getSnapshot() {
        const current = list.getSnapshot()
        if (current === previous) return summary
        const { byId, ids } = current
        if (!previous || previous.ids !== ids || (previous.byId !== byId
          && ids.some(id => !sameWorkspaceSummary(previous.byId[id], byId[id])))) summary = { byId, ids }
        previous = current
        return summary
      },
    }
  })
  const workspaceProjection = combineSnapshots([...workspaceStores, ...sessionSummaries, paths], (snapshots, previous) => {
    const workspaces = snapshots.slice(0, all.length)
    const summaries = snapshots.slice(all.length, -1)
    const groups = projectAggregateWorkspaceGroups(all, workspaces, summaries, snapshots.at(-1))
    const index = indexWorkspaceGroups(groups)
    for (const group of groups) {
      const before = previous?.index.get(group.row.workspaceId)?.group.row
      group.row = reuseWorkspace(before, group.row)
    }
    const [base, ...others] = workspaces
    return {
      groups, index,
      state: { ...base, phase: phaseOf(base, others),
        archivedSessionIds: workspaces.flatMap((snapshot, index) => snapshot.archivedSessionIds.map(all[index].sessionId)),
        pinnedSessionIds: workspaces.flatMap((snapshot, index) => snapshot.pinnedSessionIds.map(all[index].sessionId)),
      },
    }
  })
  const workspaceList = combineSnapshots([workspaceProjection, order], ([{ groups, index, state }, saved]) => {
    const ids = workspaceOrderWithNewRows(saved, groups.map(group => group.row.workspaceId), index)
    const items = ids.flatMap(id => {
      const row = index.get(id)?.group.row
      return row ? [row] : []
    })
    return { ...state, items }
  })

  function workspaceTargets(id) {
    const entry = workspaceProjection.getSnapshot().index.get(id)
    return entry ? entry.group.members : []
  }

  // 整组归档需要单个来源一次完成活动检查和归档，不能只处理聚合目录的主成员。
  function archiveWorkspaceTarget(id) {
    const members = workspaceTargets(id)
    const target = members[0]
    if (members.length === 1 && !target.implicit && owners.get(target.sourceId).workspaces.archiveAllSessions) return target
  }

  function manageWorkspace(id) {
    const entry = workspaceProjection.getSnapshot().index.get(id)
    if (entry?.member && !entry.member.implicit) return entry.member
    const registered = entry?.group.members.filter(member => member.registered) ?? []
    return registered.length === 1 ? registered[0] : undefined
  }

  function workspaceFor(source, id, namedSession) {
    if (id === undefined || !source) return undefined
    const entry = workspaceProjection.getSnapshot().index.get(id)
    const rows = source.workspaceRows.getSnapshot().items
    if (!entry) {
      const identity = legacyWorkspaceIdentity(id)
      return identity.sourceId === source.id ? rows.find(row => row.workspaceId === identity.nativeId) : undefined
    }
    if (entry.member?.sourceId === source.id) return rows.find(row => row.workspaceId === entry.member.nativeId)
    const members = new Set(entry.group.members.filter(member => member.sourceId === source.id).map(member => member.nativeId))
    const candidates = rows.filter(row => members.has(row.workspaceId))
    return candidates.find(item => item.sessionIds.includes(namedSession)) ?? candidates[0]
  }

  function visibleWorkspace(row, source) {
    const entry = row && workspaceProjection.getSnapshot().index.get(source.workspaceId(row.workspaceId))
    return entry?.group.row ?? projectWorkspace(row, source.sessionId, source.workspaceId)
  }

  function reuseBlank(source, workspace, cwd, named, preset) {
    const { ids, byId } = source.sessions.list.getSnapshot()
    const archived = source.workspaces.list.getSnapshot().archivedSessionIds
    function reusable(id) {
      const row = byId[id]
      const currentPreset = row?.projectionValues?.agentPreset
      return row?.blank && !archived.includes(id) && (cwd === undefined || row.cwd === cwd)
        && (!workspace || workspace.sessionIds.includes(id))
        && (preset === undefined || typeof currentPreset !== 'string' || currentPreset === preset)
    }
    if (named !== undefined && (byId[named] === undefined || reusable(named))) return named
    return cwd === undefined ? undefined : ids.find(reusable)
  }

  function retain(target, options) {
    options.signal?.throwIfAborted()
    const [source, childId] = own(typeof target === 'string' ? target : target.childSessionId)
    let request = childId
    if (typeof target !== 'string') {
      const [parentSource, parentId] = own(target.parentSessionId)
      if (parentSource !== source) throw new Error('子会话与父会话属于不同来源。')
      request = { ...target, parentSessionId: parentId, childSessionId: childId }
    }
    const reference = source.sessions.retain(request, options)
    if (source.id === rawBase) return reference
    const ready = reference.ready.then(source.projectBinding)
    void ready.catch(() => {})
    const release = () => reference.release()
    return { sessionId: source.sessionId(reference.sessionId), ready, release, [Symbol.dispose]: release,
      get binding() { return source.projectBinding(reference.binding) },
    }
  }

  async function mutateSession(id, action, ...parameters) {
    const [source, raw] = own(id)
    return source.workspaces[action](raw, ...parameters)
  }

  const searchSources = ids => ids === undefined ? all : all.filter(source => ids.has(source.id))
  const sessions = {
    list: sessionList,
    acpSession(id) {
      const [source, raw] = own(id)
      if (source?.kind === 'acp') return { source, raw }
    },
    binding(id) {
      const [source, raw] = own(id)
      return source.projectBinding(source.sessions.binding(raw))
    },
    scope(id) {
      const [source, raw] = own(id)
      return source.sessions.scope(raw)
    },
    scopeOf(scope) {
      const [source, raw] = scopeOwner(scope)
      return source?.sessionId(raw)
    },
    sessionOf(scope) {
      const [source, raw] = scopeOwner(scope)
      if (!source?.sessions.sessionOf(scope)) return undefined
      return source.projectBinding(source.sessions.binding(raw))?.session
    },
    retainInfo(id) {
      const [source, raw] = own(id)
      return source.sessions.retainInfo(raw)
    },
    subagentAddress(id) {
      const [source, raw] = own(id)
      const address = source.sessions.subagentAddress(raw)
      return source.id === rawBase ? address : projectAddress(address, source.sessionId)
    },
    refreshProjections(id) {
      const [source, raw] = own(id)
      return source.sessions.refreshProjections(raw)
    },
    async refresh() {
      const [result] = await Promise.allSettled(all.map(async source => source.sessions.refresh?.()))
      if (result.status === 'rejected') throw result.reason
    },
    retain,
    using: usingSession,
    async create({ workspaceId, cwd, sessionId, agentPreset } = {}) {
      const [namedOwner, namedId] = sessionId === undefined ? [] : own(sessionId)
      const [workspaceOwner, rawWorkspaceId] = workspaceId === undefined ? [] : own(workspaceId, workspaceIdentity)
      const sourceChoice = presets.get(agentPreset)
      const source = sourceChoice ?? (agentPreset === undefined ? namedOwner ?? workspaceOwner ?? native : native)
      const entry = workspaceProjection.getSnapshot().index.get(workspaceId)
      const workspace = workspaceFor(source, workspaceId, namedOwner === source ? namedId : undefined)
      const directory = cwd ?? workspace?.path ?? workspaceFor(workspaceOwner, workspaceId)?.path
        ?? entry?.group.row.path
      const targetWorkspaceId = workspace?.workspaceId ?? (!entry && workspaceOwner === source ? rawWorkspaceId : undefined)
      if (workspaceId !== undefined && targetWorkspaceId === undefined && directory === undefined) {
        throw new Error('找不到所选工作区的目录。')
      }
      const preset = sourceChoice ? undefined : agentPreset
      // 原生导航先选工作区里的空白会话。合并后这里再按真实来源选择可复用草稿。
      const blank = reuseBlank(source, workspace, directory, namedOwner === source ? namedId : undefined, preset)
      const created = await source.sessions.create({
        ...(targetWorkspaceId !== undefined && { workspaceId: targetWorkspaceId }),
        ...(source.kind === 'acp' && entry?.group.primary.sourceId === 'codex' && entry.group.row.roots?.length > 1
          && { additionalDirectories: entry.group.row.roots }),
        ...((cwd !== undefined || targetWorkspaceId === undefined) && directory !== undefined && { cwd: directory }),
        ...(blank !== undefined && { sessionId: blank }),
        ...(preset !== undefined && { agentPreset: preset }),
      })
      return source.sessionId(created)
    },
    searchResultLimit: all.reduce((sum, source) => sum + source.sessions.searchResultLimit, 0),
    searchStream(request, signal, sourceIds) {
      return streamHarnessSearch(searchSources(sourceIds), sessionIdentity, request, signal)
    },
    async search(query, signal, { sourceIds, archivedFilter } = {}) {
      signal?.throwIfAborted()
      const candidates = searchSources(sourceIds)
      if (!candidates.length) return { ok: true, value: { items: [], hasMore: false } }
      const results = await Promise.allSettled(candidates.map(async source => {
        const result = await searchSource(source, query, signal, archivedFilter)
        if (!result.ok) return result
        return { ok: true, value: { ...result.value, items: result.value.items.map(item => ({
          ...item, sessionId: source.sessionId(item.sessionId),
        })) } }
      }))
      signal?.throwIfAborted()
      const values = results.flatMap(result => result.status === 'fulfilled' && result.value.ok ? [result.value.value] : [])
      if (values.length) return { ok: true, value: {
        items: values.flatMap(value => value.items), hasMore: values.some(value => value.hasMore),
      } }
      const [failure] = results
      return failure.status === 'fulfilled' ? failure.value
        : { ok: false, error: { code: 'harness/search', message: String(failure.reason?.message ?? failure.reason) } }
    },
    async fork({ sessionId, onCreated, ...options }) {
      const [source, raw] = own(sessionId)
      const forked = await source.sessions.fork({ ...options, sessionId: raw,
        ...(onCreated && { onCreated: id => onCreated(source.sessionId(id)) }),
      })
      return source.sessionId(forked)
    },
  }

  const workspaces = {
    list: workspaceList,
    ...(native.workspaces.environments && {
      environments: native.workspaces.environments,
      unavailableDirectories: native.workspaces.unavailableDirectories,
      checkResources: resources => native.workspaces.checkResources(resources),
      updateEnvironment: (id, resources) => native.workspaces.updateEnvironment(id, resources),
    }),
    async initializeDefault(signal) {
      return visibleWorkspace(await native.workspaces.initializeDefault(signal), native)
    },
    async create(input) {
      return visibleWorkspace(await native.workspaces.create(input), native)
    },
    async rename(workspaceId, name) {
      const target = manageWorkspace(workspaceId)
      if (!target) throw new Error('请选择要改名的原生工作区来源。')
      const source = owners.get(target.sourceId)
      const renamed = await source.workspaces.rename(target.nativeId, name)
      return workspaceProjection.getSnapshot().index.get(target.displayId)?.group.row ?? visibleWorkspace(renamed, source)
    },
    delete(workspaceId) {
      const target = manageWorkspace(workspaceId)
      if (!target) throw new Error('请选择要移除的原生工作区来源。')
      return owners.get(target.sourceId).workspaces.delete(target.nativeId)
    },
    async insertBefore(workspaceId, beforeWorkspaceId) {
      const { groups, index } = workspaceProjection.getSnapshot()
      const id = index.get(workspaceId)?.group.row.workspaceId
      const before = index.get(beforeWorkspaceId)?.group.row.workspaceId
      if (!id || id === before || (!before && beforeWorkspaceId !== undefined)) return
      const next = workspaceOrderWithNewRows(order.getSnapshot(), groups.map(group => group.row.workspaceId), index)
        .filter(saved => saved !== id)
      next.splice(before === undefined ? next.length : next.indexOf(before), 0, id)
      order.set(next)
    },
    async insertSessionBefore(workspaceId, sessionId, beforeSessionId) {
      const [source, raw] = own(sessionId)
      const workspace = workspaceFor(source, workspaceId, raw)
      const [beforeOwner, before] = beforeSessionId === undefined ? [] : own(beforeSessionId)
      if (!workspace || !source.workspaces.insertSessionBefore) return undefined
      const anchor = beforeOwner === source && workspace.sessionIds.includes(before) ? before : undefined
      return projectWorkspace(await source.workspaces.insertSessionBefore(workspace.workspaceId, raw, anchor), source.sessionId, source.workspaceId)
    },
    archiveSession: (id, options) => mutateSession(id, 'archiveSession', options),
    async archiveAllSessions(id) {
      const target = archiveWorkspaceTarget(id)
      if (!target) throw new Error('此工作区不能由单一来源批量归档。')
      const source = owners.get(target.sourceId)
      const archived = await source.workspaces.archiveAllSessions(target.nativeId)
      return archived.map(source.sessionId)
    },
    unarchiveSession: id => mutateSession(id, 'unarchiveSession'),
    pinSession: id => mutateSession(id, 'pinSession'),
    unpinSession: id => mutateSession(id, 'unpinSession'),
  }

  if (workspaceAgents) {
    workspaces.sidebarFilter = workspaceSidebarFilter(owners.get('codex')?.workspaces.execFilter,
      workspaceAgents, sessionIdentity, workspaceTargets)
  }

  return { sessions, workspaces, workspaceAgents, sessionIdentity, workspaceIdentity, workspaceTargets, manageWorkspace, archiveWorkspaceTarget,
    workspaceAliases: () => workspaceProjection.getSnapshot().index }
}
