import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { findCodexSocket, withCodexReader } from './app-server.mjs'
import { codexTaskToolsConfig } from './codex-task-tools-config.mjs'
import { createTask, sendToTask } from './codex-task-write.mjs'
import { addressableThread, canonicalThreadId, isArchived, readConversationQueue } from './thread-runtime.mjs'
import { readWorktreeOptions, requireWorktreeDestination, resolveWorktreeCwd, validateWorktreeSelection } from './git-worktrees.mjs'
import { readLatestTurn } from './live-history.mjs'
import { openDelegationHost } from './task-bridge.mjs'

/** 相对路径始终相对调用线程。按分支选择时读取 Git 的登记目录，包含项目子目录。 */
export async function delegationDestination(source, { cwd, worktree }, signal) {
  if (cwd && worktree) throw new Error('请分别指定目标目录或工作树。')
  if (worktree) {
    if (worktree.baseRef) {
      const selection = validateWorktreeSelection({ kind: 'new', id: randomUUID(), baseRef: worktree.baseRef })
      return resolveWorktreeCwd(source.cwd, selection, signal)
    }
    if (worktree.path) return requireWorktreeDestination(source.cwd, resolve(source.cwd, worktree.path), signal)
    const repo = await readWorktreeOptions(source.cwd, signal)
    const trees = repo && [repo.local, ...repo.worktrees].filter(tree =>
      tree && (tree.branch === worktree.branch || tree.branchLabel === worktree.branch))
    if (trees?.length !== 1) throw new Error('无法唯一找到该分支的工作树和项目子目录。')
    return trees[0].path
  }
  const path = cwd ? resolve(source.cwd, cwd) : source.cwd
  if (!(await stat(path).catch(() => null))?.isDirectory()) throw new Error('目标目录不可用。')
  return path
}

/** 沿用任务工具的原生输入身份和网页侧提交队列。任何调用者路径、来源身份均由 Host 核对。 */
export function installDelegation(ctx, models, submit, available) {
  if (!models.directory) return
  ctx.inject(['orchestratorDelegations'], async scope => {
    const owner = new AbortController()
    scope.effect(() => () => owner.abort())
    const dispatch = scope.orchestratorDelegations.call
    await openDelegationHost(models.directory, async ({ name, args, caller, socketPath }) => {
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(120000)])
      const socket = process.env.DSH_CODEX_SOCKET ?? await findCodexSocket(signal)
      if (!available() || socketPath !== socket) throw new Error('当前来源不可用或 App Server 已变更。')
      const config = codexTaskToolsConfig(socket, models.directory)
      return withCodexReader(socket, signal, async request => {
        const source = await addressableThread(request, caller.threadId)
        if (!isAbsolute(source.cwd) || canonicalThreadId(source.id) !== canonicalThreadId(caller.threadId)) {
          throw new Error('无法核对调用者身份或目录。')
        }
        caller.threadId = source.id
        // 状态声明只允许来自正在运行的原生轮次，迟到的工具调用不能改写下一轮。
        if (name === 'report_task_status') {
          const turn = await readLatestTurn(request, source.id, 'summary')
          if (!caller.turnId || turn?.id !== caller.turnId || turn.status !== 'inProgress') {
            throw new Error('无法核对当前执行轮次，未记录任务状态。')
          }
        }
        return dispatch(name, args, caller, {
          source,
          destination: () => delegationDestination(source, args, signal),
          create: (cwd, select, created, submitting, starting) => createTask(request, args, caller, config, signal, models,
            { source, cwd, worktree: args.worktree, select, created, submitting, starting }),
          send(threadId, select, submitting) {
            if (canonicalThreadId(source.id) === canonicalThreadId(threadId)) throw new Error('不能委派给当前会话。')
            return submit(threadId, async () => {
              async function check() {
                const thread = await addressableThread(request, threadId)
                if (!['idle', 'notLoaded'].includes(thread.status?.type) || await isArchived(request, threadId)
                  || (await readConversationQueue(request, threadId)).length) {
                  throw new Error('目标已归档、正在工作、等待审批或有待发消息，请先核对目标状态。')
                }
              }
              await check()
              return sendToTask(request, { ...args, threadId }, caller, config, signal, models,
                { select, async beforeSend() { await check(); submitting() } })
            })
          },
        })
      })
    }, owner.signal)
  })
}
