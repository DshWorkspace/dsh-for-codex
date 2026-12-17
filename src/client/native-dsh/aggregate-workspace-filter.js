/** `null` 随聚合来源变化显示全部，空数组保留用户清空选择的结果。 */
export function toggleWorkspaceAgent(selection, availableIds, sourceId) {
  const current = selection ?? availableIds
  return current.includes(sourceId) ? current.filter(id => id !== sourceId) : [...current, sourceId]
}

function currentDraftId(list) {
  const current = Object.entries(list.byId).find(([, row]) => row.retainedBy.mainView > 0)
  return current?.[1].blank ? current[0] : undefined
}

/** 扁平列表保留当前正在编辑的空草稿预览。 */
export function workspaceSessionFilter(list, matchesSource) {
  const draft = currentDraftId(list)
  return id => id === draft || matchesSource(id)
}

/** 没有未归档的正式主会话时，登记和草稿都能标识工作区来源。会话行仍由原生列表决定是否显示。 */
export function filterWorkspaceRows(rows, list, matchesSource, { archivedSessionIds, archivedFilter }, selection, workspaceTargets) {
  const draft = currentDraftId(list)
  const archived = new Set(archivedSessionIds)
  const acceptsArchive = id => archivedFilter === 'show' || archived.has(id) === (archivedFilter === 'only')
  const isMain = id => {
    const summary = list.byId[id]
    return summary && summary.origin !== 'subagent' && summary.origin !== 'side'
  }
  return rows.flatMap(row => {
    const sessionIds = row.sessionIds.filter(matchesSource)
    // 先看所有来源，避免把其他来源的活动误当成空目录。归档清单补齐不应使项目消失。
    const hasActive = row.sessionIds.some(id => !archived.has(id) && isMain(id) && !list.byId[id].blank)
      || (row.previewActivity && Object.values(row.previewActivity).some(facts => facts.active))
    const allowEmpty = archivedFilter !== 'only' && !hasActive
    const pending = row.previewActivity ? selection.flatMap(id => {
      const facts = row.previewActivity[id]
      if (!facts || archivedFilter === 'only') return []
      // 仅从归档历史推断的目录不算登记。旧缓存中没有会话标记的来源只有登记或草稿。
      const keepEmpty = allowEmpty && (!facts.archived || facts.registered || facts.draft)
      return keepEmpty || facts.active || (facts.archived && archivedFilter === 'show') ? [facts.time] : []
    }) : []
    const matches = sessionIds.some(id => isMain(id) && acceptsArchive(id)
      && (!list.byId[id].blank || id === draft || allowEmpty))
    if (!pending.length && !matches) {
      if (!allowEmpty) return []
      const members = workspaceTargets(row.workspaceId)
      if (!members.some(member => member.registered && selection.includes(member.sourceId))) return []
    }
    // 来源筛选后不能用包含其他来源的缓存时间决定顺序。
    return sessionIds.length === row.sessionIds.length && !row.previewActivity
      ? [row] : [{ ...row, sessionIds, lastSessionActivityAt: Math.max(0, ...pending) || undefined }]
  })
}
