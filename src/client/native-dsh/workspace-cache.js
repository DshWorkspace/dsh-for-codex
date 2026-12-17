/** 目录信息仅在同一 Host、Profile 和入口下复用，无持久化权限时保留页面内的状态。 */
export function workspaceCacheKey(mode, name) {
  return mode?.workspaceCache && `dsh.${mode.mode}.${name}.${mode.workspaceCache}`
}

export function readWorkspaceCache(key) {
  if (!key) return
  try {
    return JSON.parse(window.localStorage.getItem(key))
  } catch {
    // 浏览器禁止存储或旧记录损坏时由实际清单重新建立。
  }
}

export function writeWorkspaceCache(key, value) {
  if (!key) return
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 写入失败不能阻断目录刷新。
  }
}

function previewFields(previewActivity) {
  const time = Math.max(...Object.values(previewActivity).map(item => item.time))
  return { previewActivity, lastSessionActivityAt: time || undefined }
}

/** 只缓存展示所需的目录字段。分来源保存活动，清单不完整时可以保留尚未返回的部分。 */
export function openWorkspaceCache(key, sources) {
  const saved = readWorkspaceCache(key)
  let records = Array.isArray(saved) ? saved.filter(item =>
    typeof item?.workspaceId === 'string' && typeof item.path === 'string' && typeof item.title === 'string'
    && Object.keys(item.activity ?? {}).some(id => sources.includes(id))) : []
  const hasRows = records.length > 0

  function update(rows, ready, activityOf) {
    const waiting = new Map()
    if (ready.size < sources.length) {
      for (const [index, item] of records.entries()) {
        const activity = Object.fromEntries(Object.entries(item.activity)
          .filter(([id, facts]) => sources.includes(id) && !ready.has(id) && Number.isFinite(facts?.time)))
        if (Object.keys(activity).length) waiting.set(item.workspaceId, { index, item, activity })
      }
    }
    const next = []
    const display = waiting.size ? [] : rows
    for (const row of rows) {
      const { workspaceId, path, title, createdAt, updatedAt } = row
      const activity = activityOf(row)
      let previewActivity
      // 已核对的别名和主目录共享一行，即使两个来源在不同时间完成加载。
      for (const id of [workspaceId, ...(row.workspaceAliases ?? [])]) {
        const pending = waiting.get(id)
        if (!pending) continue
        previewActivity ??= Object.create(null)
        for (const [source, facts] of Object.entries(pending.activity)) {
          const prior = activity[source]
          activity[source] = previewActivity[source] = {
            time: Math.max(prior?.time ?? 0, facts.time),
            registered: prior?.registered || facts.registered,
            draft: prior?.draft || facts.draft,
            active: prior?.active || facts.active,
            archived: prior?.archived || facts.archived,
          }
        }
        waiting.delete(id)
      }
      if (Object.keys(activity).length) next.push({ workspaceId, path, title, createdAt, updatedAt, activity })
      if (display !== rows) display.push(previewActivity ? { ...row, ...previewFields(previewActivity) } : row)
    }
    // 按上次位置插入尚未就绪的目录。活动来源自己的行已按当前手动顺序排好。
    for (const { index, item, activity } of waiting.values()) {
      const { workspaceId, path, title, createdAt, updatedAt } = item
      const header = { workspaceId, path, title, createdAt, updatedAt }
      next.splice(index, 0, { ...header, activity })
      display.splice(index, 0, { ...header, sessionIds: [], preview: true, ...previewFields(activity) })
    }
    records = next
    return display
  }

  return { hasRows, update, save: () => writeWorkspaceCache(key, records) }
}
