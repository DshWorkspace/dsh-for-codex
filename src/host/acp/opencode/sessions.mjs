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

async function rewind(client, info, params, signal) {
  const sessionID = info.id
  // 已有暂存点可能带文件恢复，不能移动、提交或清除另一客户端的操作。
  if (info.revert) throw new AcpHostError('请先在 OpenCode 中处理已暂存的回退。', 409)
  const revert = await client.session.revert.stage({ sessionID, messageID: params.cursorId, files: false })
  // commit 不接受预期的末端或暂存 ID。暂存后消息仍可读取，紧邻提交复核原生末端和暂存点，
  // 检测到另一端的更改时也不代为清除其暂存或处理待发消息。
  const [current, page, queue] = await Promise.all([
    openCodeInfo(client, params, signal),
    client.message.list({ sessionID, order: 'desc', limit: 1 }, { signal }),
    client.session.inbox.list({ sessionID }, { signal }),
  ])
  if (page.data[0]?.id !== params.nativeHeadId || queue.length || [revert, current.revert].some(item =>
    item?.messageID !== params.cursorId || item.partID || item.snapshot || item.files?.length)) {
    throw new AcpHostError('OpenCode 会话或暂存点已变化，未提交回退，请在原生客户端核对。', 409)
  }
  try {
    await client.session.revert.commit({ sessionID })
  } catch {
    throw new AcpHostError('无法确认 OpenCode 回退是否完成，请先核对原生历史。', 409)
  }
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
  // 网页队列只显示用户输入，原生 inbox 中还可能有压缩或工作目录变更。
  const [active, queue] = await Promise.all([
    client.session.active({ signal }),
    method === '_session/rewind' ? client.session.inbox.list({ sessionID }, { signal }) : [],
  ])
  if (active[sessionID]) throw new AcpHostError('OpenCode 会话仍在运行，请先停止或等待结束。', 409)
  if (queue.length) throw new AcpHostError('请先处理 OpenCode 中的待发消息，再修改对话记录。', 409)
  switch (method) {
    case 'session/archive': return client.session.update({ sessionID, archived: true })
    case 'session/delete':
      await checkChildren(client, sessionID, active, signal)
      return client.session.remove({ sessionID })
    case 'session/fork': {
      // 回复之后第一条消息也可能是独立 Shell 或手动压缩。
      const fork = await client.session.fork({ sessionID, before: params.baseHistoryBlobId })
      return { sessionId: fork.id }
    }
    case '_session/rewind': return rewind(client, info, params, signal)
    default: throw new AcpHostError('OpenCode 未提供此操作。', 409)
  }
}
