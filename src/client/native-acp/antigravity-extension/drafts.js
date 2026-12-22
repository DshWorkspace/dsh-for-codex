import { isLocalSessionId } from '../../../shared/local-session.js'
import { acpMessageText } from '../../../shared/acp-messages.js'

const prefix = (profile, agent) => 'dsh.agy.draft.' + JSON.stringify([profile, agent]) + '.'

function read(storage, key) {
  const rows = []
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i)
    if (!name?.startsWith(key)) continue
    try {
      const row = JSON.parse(storage.getItem(name))
      if (typeof row?.text === 'string' && row.text && typeof row.id === 'string' && name.endsWith('.' + row.id)) rows.push(row)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return rows.sort((a, b) => a.time - b.time)
}

/** 新建页的随机 ID 尚未进入 agy 目录。让刷新后的 DSH 仍能按原来选中的 ID 打开它。 */
export function savedAntigravitySessions(agent) {
  const profile = globalThis.__DSH_CODEX_WEB_MODE__?.workspaceCache
  if (!profile) return []
  const sessions = new Map()
  try {
    for (const row of read(window.localStorage, prefix(profile, agent) + 'new.')) {
      if (isLocalSessionId(row.sessionId) && typeof row.cwd === 'string' && Number.isFinite(row.time)) {
        sessions.set(row.cwd, { sessionId: row.sessionId, cwd: row.cwd, blank: true, webDraft: true,
          updatedAt: new Date(row.time).toISOString() })
      }
    }
  } catch { /* 打开输入框时会报告存储错误。 */ }
  return [...sessions.values()]
}

/** 一个页面绑定的草稿。每份未决提交单独保存，收到历史时按提交前的原生位置逐一消耗。 */
export function createAntigravityDrafts(agent, info, profile = globalThis.__DSH_CODEX_WEB_MODE__?.workspaceCache, storage) {
  const listeners = new Set()
  let snapshot
  let current
  let pending = []
  let conflicts = []
  let unavailable = false
  let failed = false
  let blocked = false
  let conflict = false
  let restore
  let restoring
  let turns = isLocalSessionId(info.sessionId) ? [] : undefined
  let submitted
  const key = () => prefix(profile, agent) + (isLocalSessionId(info.sessionId)
    ? 'new.' + JSON.stringify(info.cwd) : 'session.' + JSON.stringify(info.sessionId)) + '.'
  function publish() {
    snapshot = { review: [...pending, ...conflicts, ...(blocked && current ? [current] : [])],
      unavailable, failed, restoring, ready: Boolean(restore), conflict }
    for (const notify of listeners) notify()
  }
  function load() {
    if (!profile) { failed = true; return }
    try {
      storage ??= window.localStorage
      const rows = read(storage, key())
      pending = rows.filter(row => row.pending)
      conflicts = rows.filter(row => !row.pending)
      current = conflicts.pop()
    } catch { failed = true }
  }
  function remove(row, scope = key()) {
    if (!storage || !row) return
    const name = scope + row.id
    try {
      if (storage.getItem(name) === JSON.stringify(row)) storage.removeItem(name)
    } catch { failed = true }
  }
  function write(fields, previous) {
    const row = { id: previous?.id ?? crypto.randomUUID(), sessionId: info.sessionId, cwd: info.cwd, time: Date.now(), ...fields }
    if (storage) try {
      // 另一个标签页已经修改或发送同一稿时分开保留，禁止写回旧版本。
      if (previous && storage.getItem(key() + previous.id) !== JSON.stringify(previous)) row.id = crypto.randomUUID()
      storage.setItem(key() + row.id, JSON.stringify(row))
    } catch { failed = true }
    return row
  }
  function edit(text) {
    conflict = false
    restoring = undefined
    if (blocked && current) {
      conflicts.push(current)
      current = undefined
    }
    blocked = false
    if (!text) remove(current)
    current = text ? write({ text }, current) : undefined
    // 标题栏不呈现正在编辑的普通草稿，避免每个输入字符都触发 React 更新。
    if (snapshot.failed !== failed || snapshot.conflict || snapshot.restoring || snapshot.review.length) publish()
  }
  function discard(row) {
    if (row.id === submitted?.id) submitted = undefined
    if (row.id === restoring?.id) restoring = undefined
    conflict = false
    if (current === row) { current = undefined; blocked = false }
    pending = pending.filter(item => item.id !== row.id)
    conflicts = conflicts.filter(item => item.id !== row.id)
    remove(row)
    publish()
  }
  function submit(text) {
    if (!text.trim()) return
    restoring = undefined
    if (blocked && current) conflicts.push(current)
    submitted = write({ text, pending: true, after: turns?.length, anchor: turns?.at(-1)?.userId }, blocked ? undefined : current)
    pending.push(submitted)
    current = undefined
    blocked = false
    publish()
  }
  function history(next, sessionId = info.sessionId) {
    if (sessionId !== info.sessionId) return
    turns = next
    if (!pending.some(row => row.after != null && row.after < next.length)) return
    // 其他标签页的同文提交可能也在等待这条回执。共用同一份提交顺序，不能各自核销一次。
    if (storage && !failed) {
      try {
        pending = read(storage, key()).filter(row => row.pending)
      } catch { failed = true }
    }
    // 一条历史只能确认一个副本。即使刷新，剩下的重复提交也要从已消耗的位置之后核对。
    const consumed = []
    let position = 0
    const remaining = []
    for (let row of pending) {
      if (row.after == null || row.after > turns.length || (row.after && turns[row.after - 1]?.userId !== row.anchor)) {
        remaining.push(row)
        continue
      }
      let index = Math.max(position, row.after)
      while (index < turns.length && acpMessageText(turns[index].content).trim() !== row.text.trim()) index++
      if (index < turns.length) {
        consumed.push(row)
        position = index + 1
      } else {
        if (position > row.after) row = write({ text: row.text, pending: true, after: position,
          anchor: turns[position - 1].userId, time: row.time }, row)
        remaining.push(row)
      }
    }
    for (const row of consumed) {
      if (submitted?.id === row.id) submitted = undefined
      if (restoring?.id === row.id) restoring = undefined
      remove(row)
    }
    pending = remaining
    publish()
  }
  function adopt(session) {
    const old = key()
    const move = isLocalSessionId(info.sessionId) && submitted && info.cwd === session.cwd
    info = session
    turns = undefined
    if (move) {
      // 新建页可能还留有更早失败的首发，它们并不属于刚创建的正式会话。
      const rows = [submitted, current].filter(Boolean)
      for (const row of rows) {
        const next = write({ ...row, sessionId: session.sessionId, cwd: session.cwd })
        if (!failed) remove(row, old)
        if (row === current) current = next
        else pending = [next]
      }
      conflicts = []
    } else {
      current = undefined
      pending = []
      conflicts = []
      load()
    }
    submitted = restoring = restore = undefined
    conflict = blocked = false
    publish()
  }

  function request(row) {
    if (!restore || !row || restoring) return
    conflict = false
    restoring = row
    restore(row.text)
    publish()
  }
  load()
  publish()
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    getSnapshot: () => snapshot,
    get current() { return current },
    get pending() { return pending },
    edit, submit, discard, history, adopt, request,
    disconnect(missing = false) {
      restore = restoring = undefined
      unavailable = missing
      if (missing && current) blocked = true
      publish()
    },
    receive({ type, text }, send) {
      if (type === 'unavailable') return this.disconnect(true)
      if (typeof text !== 'string') return
      if (type === 'editor') {
        restore = send
        unavailable = false
        blocked = Boolean(current && text && text !== current.text)
        if (!text && current) request(current)
        else publish()
      } else if (type === 'edit') edit(text)
      else if (type === 'submit') submit(text)
      else if (type === 'continued' && submitted?.text === text) {
        discard(submitted)
      } else if (restoring?.text === text && (type === 'restored' || type === 'conflict')) {
        const row = restoring
        restoring = undefined
        if (type === 'conflict') {
          conflict = true
          if (row === current) blocked = true
        } else if (row !== current) {
          if (current && current.text !== text) conflicts.push(current)
          else remove(current)
          current = write({ text }, row)
          pending = pending.filter(item => item.id !== row.id)
          conflicts = conflicts.filter(item => item.id !== row.id)
          blocked = false
        }
        publish()
      }
    },
  }
}
