import { isAbsolute } from 'node:path'
import { subagentParentThreadId } from '../shared/codex-subagents.js'
import { CodexRpcError, readCodex, withCodexReader } from './app-server.mjs'
import { withBlankDraft } from './catalog.mjs'
import { invalidCapabilityRequest, requiredValue } from './codex-capability-route.mjs'
import { json } from './json-route.mjs'
import { isArchived } from './thread-runtime.mjs'
import { changeThreadDirectory } from './worktree-actions.mjs'
import { isWorkspaceDirectory, resolveWorkspacePaths } from './workspace-paths.mjs'

function checkSource(thread, expectedCwd, expectedProjectId) {
  if (thread.ephemeral || withBlankDraft(thread).blank || subagentParentThreadId(thread)) {
    throw invalidCapabilityRequest('只能移动已保存的主会话。')
  }
  if (thread.cwd !== expectedCwd || (thread.projectId ?? null) !== expectedProjectId) {
    throw invalidCapabilityRequest('会话归属或工作目录已变化，请重新选择。')
  }
}

/** 登记项目以原生 ID 为准，不能在选中的项目被删除或改根后退回到同名目录。 */
async function destination(rpc, { cwd, projectId, expectedCwd, switchCwd }, openProject) {
  if (projectId) {
    const { project } = await rpc('project/read', { projectId })
    const root = project?.roots[0]?.path
    const paths = await resolveWorkspacePaths([root])
    if ((paths[root] ?? root) !== cwd) throw invalidCapabilityRequest('目标项目已变化，请重新选择。')
  }
  if ((switchCwd || !projectId) && !await isWorkspaceDirectory(cwd)) {
    throw invalidCapabilityRequest('目标工作目录不存在或不可用。')
  }
  // 保留不同的工作目录时才需要为目录分组登记项目，不运行整组转换。
  if (!projectId && !switchCwd && expectedCwd !== cwd) return (await openProject(rpc, cwd)).project
}

async function snapshot(thread, project) {
  const workspacePaths = await resolveWorkspacePaths([thread.cwd, ...(project?.roots.map(root => root.path) ?? [])])
  return { thread, project, workspacePaths }
}

/** 先切换并确认执行目录，再改归属。两次原生写入之间失败时回传可继续操作的实际状态。 */
export function moveThread(socketPath, signal, input, submit, openProject, profileDirectory) {
  const { threadId, expectedCwd, expectedProjectId, cwd, projectId, switchCwd } = input
  if (!requiredValue(threadId) || !requiredValue(cwd) || !isAbsolute(cwd) || !requiredValue(expectedCwd)
    || !isAbsolute(expectedCwd) || typeof switchCwd !== 'boolean'
    || (projectId !== null && !requiredValue(projectId)) || (expectedProjectId !== null && !requiredValue(expectedProjectId))) {
    throw invalidCapabilityRequest('请选择有效的会话及目标工作区。')
  }
  return submit(threadId, () => withCodexReader(socketPath, signal, async rpc => {
    const read = async () => (await rpc('thread/read', { threadId })).thread
    const current = await read()
    checkSource(current, expectedCwd, expectedProjectId)
    const targetCwd = switchCwd ? cwd : expectedCwd
    const changing = targetCwd !== expectedCwd
    if (changing && (current.archived || current.canAcceptDirectInput === false || await isArchived(rpc, threadId))) {
      throw invalidCapabilityRequest('此会话只能移动归属，请取消切换工作目录。')
    }
    const project = await destination(rpc, input, openProject)
    const targetId = project?.id ?? projectId
    try {
      const thread = changing ? await changeThreadDirectory(rpc, current, cwd, signal, profileDirectory) : await read()
      checkSource(thread, targetCwd, expectedProjectId)
      if (targetId === expectedProjectId) return snapshot(thread, project)
      await rpc('thread/metadata/update', { threadId, projectId: targetId ?? '' })
      const updated = await read()
      if (updated.cwd !== targetCwd || (updated.projectId ?? null) !== targetId) {
        throw invalidCapabilityRequest('未能确认工作区变更，请核对当前归属。')
      }
      return snapshot(updated, project)
    } catch (error) {
      // 回执丢失时原连接可能已断开。只重读，不自动重发写入。
      const result = await readCodex('thread/read', { threadId }, socketPath, signal).catch(() => null)
      const actual = result?.thread
      if (actual?.cwd === targetCwd && (actual.projectId ?? null) === targetId) return snapshot(actual, project)
      if ((changing || project) && actual?.cwd === targetCwd && (actual.projectId ?? null) === expectedProjectId) {
        const completed = changing ? '工作目录已切换' : '目标项目已登记'
        return json({ error: completed + '，会话归属未更新。' + error.message,
          moveRecovery: await snapshot(actual, project) }, 409)
      }
      if (error instanceof CodexRpcError && error.data?.reason) {
        return json({ error: error.message, reason: error.data.reason }, 409)
      }
      throw error
    }
  }))
}
