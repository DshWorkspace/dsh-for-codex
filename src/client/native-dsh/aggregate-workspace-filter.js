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

/** 来源筛选启用时，仅显示含有匹配且可见会话的工作区。 */
export function filterWorkspaceRows(rows, list, matchesSource, { archivedSessionIds, archivedFilter }, selection) {
  const draft = currentDraftId(list)
  const archived = new Set(archivedSessionIds)
  const acceptsArchive = id => archivedFilter === 'show' || archived.has(id) === (archivedFilter === 'only')
  return rows.flatMap(row => {
    const sessionIds = row.sessionIds.filter(matchesSource)
    const pending = row.previewActivity ? selection.flatMap(id => {
      const facts = row.previewActivity[id]
      if (!facts || archivedFilter === 'only') return []
      return facts.active || (facts.archived && archivedFilter === 'show') ? [facts.time] : []
    }) : []
    if (!pending.length && !sessionIds.some(id => {
      const summary = list.byId[id]
      return summary && summary.origin !== 'subagent' && (!summary.blank || id === draft)
        && acceptsArchive(id)
    })) return []
    // 来源筛选后不能用包含其他来源的缓存时间决定顺序。
    return sessionIds.length === row.sessionIds.length && !row.previewActivity
      ? [row] : [{ ...row, sessionIds, lastSessionActivityAt: Math.max(0, ...pending) || undefined }]
  })
}
