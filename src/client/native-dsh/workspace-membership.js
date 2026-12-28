import { attachDshWorkspace } from '../api.js'
import { replaceMethod } from './replace-method.js'
import { adaptSlot } from './slot-adapter.js'

/** 观察本次显式导航已打开的绑定，避免预读、启动恢复或后台会话触发归入。 */
function afterOpen(sessionId, session, selection, attach) {
  const stop = () => { stopSelection(); stopSession() }
  function check() {
    const { openState, blank, removed } = session.getSnapshot()
    if (selection.getSnapshot().sessionId !== sessionId || removed || openState === 'error') return stop()
    if (openState !== 'open') return
    stop()
    // 冷会话的目录摘要可能缺少空白标记。载入完成后再核对正式的会话投影。
    if (!blank && !session.projections.faceOf('sessionListMetadata').getSnapshot()?.blank) attach(sessionId)
  }
  const stopSelection = selection.subscribe(check)
  const stopSession = session.subscribe(check)
  check()
  return stop
}

/** 在聚合页只使用原生 DSH 的工作区成员表；按目录临时合并的行没有原生归属。 */
export function installWorkspaceMembership(ctx, native, owns = () => true) {
  ctx.inject(['uiWorkspace', 'sessions', 'workspaces', 'conversation'], scope => {
    const { sessions, workspaces } = native ?? scope
    const { conversation, uiWorkspace } = scope
    if (native) adaptSlot(scope, 'shell.overlay', entry => entry.options?.id === 'workspace.edit-project', (inject, component) => ({
      component,
      inject(...args) {
        const props = inject(...args)
        return { ...props, async saveProject(project, change) {
          await props.saveProject(project, change)
          // 原生保存按旧行 ID 校正空白会话。主目录或根数量变化会重建聚合行，环境身份保持不变。
          if (!change.resources || !project.defaultEnvironmentId) return
          const current = scope.workspaces.list.getSnapshot().items.find(row => row.defaultEnvironmentId === project.defaultEnvironmentId)
          if (current && current.workspaceId !== project.workspaceId) uiWorkspace.realignBlank(current.workspaceId)
        } }
      },
    }))
    function eligible(id) {
      if (!owns(id)) return false
      const row = sessions.list.getSnapshot().byId[id]
      return row && row.origin !== 'subagent' && row.origin !== 'side'
        && !workspaces.list.getSnapshot().items.some(item => item.sessionIds.includes(id))
    }
    function attach(id) {
      if (!eligible(id)) return
      void attachDshWorkspace(id).catch(error => scope.logger.warn('无法归入 DSH 工作区', error))
    }

    scope.effect(() => {
      const send = conversation.sendSession
      // 发送回执和原生消息回显均由 DSH 汇合为 success。发送期间用户可以切到别的会话。
      return replaceMethod(conversation, 'sendSession', async function (session, ...args) {
        const id = session.sessionId
        if (!session.getSnapshot().blank || !eligible(id)) return send.call(this, session, ...args)
        // 空白会话不进入最近浏览列表。首发交接结束前留住原绑定，防止切换主视图取消提交。
        const held = sessions.retain(id, { source: 'draft' })
        try {
          const result = await send.call(this, session, ...args)
          if (result.kind === 'success') attach(id)
          return result
        } finally {
          held.release()
        }
      })
    })

    adaptSlot(scope, 'sidebar.workspaces', entry => entry.locale === 'workspace', (inject, component) => {
      let stop
      return {
        component,
        inject(...args) {
          const props = inject(...args)
          return { ...props, open(id) {
            stop?.()
            props.open(id)
            if (!eligible(id)) return
            const binding = sessions.binding(id)
            if (binding) stop = afterOpen(id, binding.session, uiWorkspace.selection, attach)
          } }
        },
        dispose: () => stop?.(),
      }
    })
  })
}
