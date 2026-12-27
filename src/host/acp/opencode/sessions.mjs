import { isAbsolute } from 'node:path'
import { AcpHostError } from '../errors.mjs'

/** OpenCode 的分支和子任务是两种关系。只有 parentID 受子会话的只读限制。 */
export function openCodeRow(info, active) {
  const { id, title, location, time, parentID, model } = info
  return {
    sessionId: id, cwd: location.directory, title, updatedAt: new Date(time.updated).toISOString(),
    archived: time.archived != null, running: !!active[id], readThrough: time.viewed, idle: time.idle,
    ...(parentID && { parentId: parentID }),
    ...(model && { model: model.providerID + '/' + model.id }),
  }
}

export async function openCodePage(client, { cwd, cursor }, signal) {
  // 不传 archived 时包含归档会话。后续游标已经包含首个请求的筛选条件。
  const [page, active] = await Promise.all([
    client.session.list(cursor ? { cursor } : { directory: cwd, limit: 200 }, { signal }),
    client.session.active({ signal }),
  ])
  return { sessions: page.data.filter(row => isAbsolute(row.location.directory)
    && (cwd == null || row.location.directory === cwd)).map(row => openCodeRow(row, active)), nextCursor: page.cursor.next }
}

/** 会话可被其他客户端移动。禁止继续沿用旧目录的附件、授权或写入目标。 */
export async function openCodeInfo(client, { sessionId, cwd, parentId }, signal) {
  const info = await client.session.get({ sessionID: sessionId }, { signal })
  if (info.id !== sessionId || info.location.directory !== cwd || info.parentID !== parentId) {
    throw new AcpHostError('OpenCode 会话目录或归属已变更，请刷新后重试。', 409)
  }
  return info
}

async function rewind(client, info, params) {
  const sessionID = info.id
  // 已有暂存点可能带文件恢复，不能移动、提交或清除另一客户端的操作。
  if (info.revert) throw new AcpHostError('请先在 OpenCode 中处理已暂存的回退。', 409)
  const revert = await client.session.revert.stage({ sessionID, messageID: params.cursorId, files: false })
  if (revert.messageID !== params.cursorId || revert.snapshot || revert.files?.length) {
    throw new AcpHostError('OpenCode 回退边界与预期不一致，请在原生客户端核对。', 409)
  }
  await client.session.revert.commit({ sessionID })
  return { rewound: true }
}

// 删除会级联到所有子任务，不能仅凭当前页的根会话状态判断是否安全。
async function checkChildren(client, id, active, signal) {
  for (const sessionID of Object.keys(active)) {
    const seen = new Set()
    let child = sessionID
    while (child && !seen.has(child)) {
      if (child === id) throw new AcpHostError('OpenCode 会话或子任务仍在运行，请先停止或等待结束。', 409)
      seen.add(child)
      child = (await client.session.get({ sessionID: child }, { signal })).parentID
    }
  }
}

export async function changeOpenCodeSession(client, method, params, signal) {
  const info = await openCodeInfo(client, params, signal)
  const sessionID = info.id
  if (method === 'session/set_title') return client.session.update({ sessionID, title: params.title })
  if (method === 'session/view') {
    if (info.time.idle !== params.idle) return false
    await client.session.view({ sessionID, idle: params.idle })
    return true
  }
  if (method === 'session/unarchive') return client.session.update({ sessionID, archived: false })
  const active = await client.session.active({ signal })
  if (active[sessionID]) throw new AcpHostError('OpenCode 会话仍在运行，请先停止或等待结束。', 409)
  switch (method) {
    case 'session/archive': return client.session.update({ sessionID, archived: true })
    case 'session/delete':
      await checkChildren(client, sessionID, active, signal)
      return client.session.remove({ sessionID })
    case 'session/fork': {
      // 非末轮分支的锚点是下一条用户输入，末轮分支则由公共历史操作核对后复制完整历史。
      const fork = await client.session.fork({ sessionID, before: params.baseHistoryBlobId })
      return { sessionId: fork.id }
    }
    case '_session/rewind': return rewind(client, info, params)
    default: throw new AcpHostError('OpenCode 未提供此操作。', 409)
  }
}
