import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, Checkbox, Modal, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import { useRef, useState } from 'react'
import { writeProjectAction } from '../api.js'
import { workspaceProjectId } from '../workspaces.js'
import { subagentParentThreadId } from '../../shared/codex-subagents.js'

const locale = 'codex.move-session'
const labels = {
  zh: {
    title: '移动到工作区', pick: '选择工作区', change: '同时切换工作目录', keep: '续聊仍使用原工作目录',
    archived: '已归档的会话只能更改归属。', register: '将复用或登记目标 Codex 项目，仅移动这条会话。',
    unavailable: '目标工作区已不可用，请重新选择。', cancel: '取消', move: '移动', retry: '重试', done: '已移到「{name}」。',
  },
  en: {
    title: 'Move to workspace', pick: 'Choose workspace', change: 'Also switch working directory',
    keep: 'Future turns will keep using', archived: 'Only the project can change for an archived session.',
    register: 'This will use or register a Codex project for the destination and move only this session.',
    unavailable: 'The destination is no longer available. Choose another workspace.',
    cancel: 'Cancel', move: 'Move', retry: 'Retry', done: 'Moved to “{name}”.',
  },
}

function MoveDialog({ request, destination, publish, close, renderFactorySlot, t }) {
  const [thread, setThread] = useState(request.thread)
  const [target, setTarget] = useState()
  const [open, setOpen] = useState(false)
  const canSwitch = !thread.archived && thread.canAcceptDirectInput !== false
  const [switchCwd, setSwitchCwd] = useState(canSwitch)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const anchorRef = useRef(null)
  const register = target && !target.projectId && !switchCwd && target.cwd !== thread.cwd
  const unchanged = target && target.projectId === (thread.projectId ?? null)
    && !register && (!switchCwd || target.cwd === thread.cwd)

  function pick(id) {
    setOpen(false)
    const next = destination(id)
    setTarget(next)
    setError(next ? '' : t('unavailable'))
  }

  async function confirm() {
    const latest = destination(target.id)
    if (!latest || latest.cwd !== target.cwd || latest.projectId !== target.projectId) {
      setTarget(undefined)
      setError(t('unavailable'))
      return
    }
    setPending(true)
    setError('')
    try {
      const result = await writeProjectAction({
        action: 'move-thread', threadId: thread.id, expectedProjectId: thread.projectId ?? null, expectedCwd: thread.cwd,
        projectId: target.projectId, cwd: target.cwd, switchCwd,
      })
      publish(result)
      close(target.title)
    } catch (failure) {
      if (failure.moveRecovery) {
        publish(failure.moveRecovery)
        const { thread: actual, project } = failure.moveRecovery
        setThread({ ...thread, ...actual })
        // 仅改归属时新登记的项目可能已合入同一聚合行，重试要沿用这次登记。
        if (project) {
          const registered = destination(target.id)
          if (registered?.projectId === project.id && registered.cwd === target.cwd) setTarget(registered)
        }
      }
      setError(failure.message)
      setPending(false)
    }
  }

  const cancel = () => { if (!pending) close() }
  return <Modal open title={t('title')} description={request.displayTitle} onClose={cancel} closeLabel={t('cancel')}
    footer={<>
      <Button variant="outline" disabled={pending} onClick={cancel}>{t('cancel')}</Button>
      <Button variant="primary" disabled={pending || !target || unchanged} onClick={confirm}>{t(error ? 'retry' : 'move')}</Button>
    </>}>
    <Button ref={anchorRef} variant="outline" data-modal-autofocus disabled={pending} aria-haspopup="menu"
      aria-expanded={open} onClick={() => setOpen(value => !value)}>{target?.title ?? t('pick')}</Button>
    {renderFactorySlot('workspace.picker', { open, anchorRef, selectedId: target?.id, onPick: pick, onClose: () => setOpen(false) })}
    {target && <p><PathLabel path={target.cwd} /></p>}
    <p><Checkbox label={t('change')} checked={switchCwd} disabled={pending || !canSwitch}
      onChange={value => { setSwitchCwd(value); setError('') }} /></p>
    {thread.archived && <p>{t('archived')}</p>}
    {!switchCwd && <p>{t('keep')} <PathLabel path={thread.cwd} /></p>}
    {register && <p>{t('register')}</p>}
    {error && <p role="alert">{error}</p>}
  </Modal>
}

/** 菜单只读取侧栏主会话，不为移动操作打开或选中会话。 */
export function installMoveSession(ctx, catalog, projectIcon, codexMember, nativeThreadId = id => id) {
  const moveRequest = createSnapshotStore(null)
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  ctx.inject(['contextMenus', 'remoteAccess', 'workspaces'], scope => {
    const { contextMenus, remoteAccess, workspaces } = scope
    const access = id => remoteAccess.source('session', id, 'workspace/insertSessionBefore')
    scope.effect(() => contextMenus.register({
      id: 'codex.move-session', target: 'session', order: 350,
      observe: ({ sessionId }) => [scope.locale, catalog.store, access(sessionId)],
      resolve({ sessionId, displayTitle }) {
        const id = nativeThreadId(sessionId)
        if (!id || !access(sessionId).getSnapshot()) return []
        const thread = catalog.store.getSnapshot().threads.find(item => item.id === id)
        if (!thread?.cwd || thread.blank || thread.localDraft || thread.ephemeral || subagentParentThreadId(thread)) return []
        return [{ id: 'move', label: t('title'), icon: { key: projectIcon },
          run: () => moveRequest.set({ thread, displayTitle }) }]
      },
    }))
    function destination(id) {
      const row = workspaces.list.getSnapshot().items.find(item => item.workspaceId === id)
      if (!row?.path || !remoteAccess.source('workspace', id, 'session/create').getSnapshot()) return
      const member = codexMember?.(id)
      const projectId = workspaceProjectId(codexMember ? member?.nativeId : id) ?? null
      return { id, title: row.title, projectId, cwd: member?.path ?? row.path }
    }
    function publish({ thread, project, workspacePaths }) {
      if (project) catalog.acceptProject(project, workspacePaths)
      catalog.acceptThread(thread, workspacePaths)
    }
    function close(name) {
      moveRequest.set(null)
      if (name) contextMenus.notify(t('done', { name }), true)
    }
    scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: 'codex-move-session', locale,
      inject: () => ({ hooks: { moveRequest }, destination, publish, close }),
    }, function MoveOverlay(props) {
      const request = props.useMoveRequest(value => value)
      return request && <MoveDialog key={request.thread.id} {...props} request={request} />
    }))
  })
}
