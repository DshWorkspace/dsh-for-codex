import { harnessPresetId } from './harness-controllers.js'

const editable = input => input.phase === 'plain' || input.phase === 'claimed'
const hasDraft = input => input.draft !== '' || input.attachmentIds.length > 0

/** 空态和侧栏预览读取同一个来源。已有工作区的草稿以实际打开的会话为准。 */
export function createAggregateDraftPicker(sources, { sessionIdentity, sessions, workspaces }, staged) {
  const choices = sources.filter(source => !source.retiring)
  const byId = new Map(sources.map(source => [source.id, source]))
  const available = id => choices.some(source => source.id === id)
  const sessionSource = id => byId.get(sessionIdentity(id).sourceId)
  let previousRows
  let retained
  function currentSession() {
    const rows = sessions.list.getSnapshot().byId
    if (rows !== previousRows) {
      previousRows = rows
      retained = Object.values(rows).find(session => (session.retainedBy?.mainView ?? 0) > 0)
    }
    return retained
  }
  const workspaceOf = id => workspaces.list.getSnapshot().items.find(workspace => workspace.sessionIds.includes(id))
  const stagedSource = () => byId.get(staged.getSnapshot())
  function sourceForSession(id) {
    if (id === undefined) return stagedSource() ?? choices[0]
    const row = sessions.list.getSnapshot().byId[id]
    const owner = sessionSource(id)
    if (row?.blank && (row.retainedBy?.mainView ?? 0) > 0 && !workspaceOf(id)) return stagedSource() ?? owner
    return owner
  }

  function start(navigation, sourceId, workspaceId) {
    if (!available(sourceId)) return
    if (workspaceId === undefined) staged.set(sourceId)
    navigation.startSession(workspaceId, { agentPreset: harnessPresetId(sourceId) })
  }

  return {
    choices,
    sourceForSession,
    getSnapshot: () => sourceForSession(currentSession()?.id),
    getBlankSessionId() {
      const session = currentSession()
      return session?.blank ? session.id : undefined
    },
    subscribe(listener) {
      const disposers = [staged, sessions.list, workspaces.list].map(store => store.subscribe(listener))
      return () => { for (const dispose of disposers) dispose() }
    },
    start,
    /** 跨来源选模型须取得本次导航实际打开的空白会话，不能把稍后选中的会话当成目标。 */
    async openDraft(navigation, sourceId, workspaceId) {
      if (!available(sourceId) || !workspaces.list.getSnapshot().items.some(row => row.workspaceId === workspaceId)) return
      let target
      await navigation.openWorkspace(workspaceId, id => { target = id }, { agentPreset: harnessPresetId(sourceId) })
      const current = () => target && navigation.selection.getSnapshot().sessionId === target
      if (!current() || sessionSource(target)?.id !== sourceId) return
      return sessions.using(target, { source: 'draft' }, ({ binding }) => {
        const state = binding.session.getSnapshot()
        if (current() && state.blank && state.openState !== 'error') return target
      })
    },
    async choose(scope, sourceId, sessionId, t) {
      if (!available(sourceId)) return
      const current = currentSession()
      // 快速切换后，可能仍有一个旧菜单等待事件。只允许编辑当前草稿。
      if (sessionId !== current?.id || (current && !current.blank)) return
      const workspace = current && workspaceOf(current.id)
      if (!workspace) return staged.set(sourceId)
      if (sourceId === sessionSource(sessionId)?.id) return

      const { uiWorkspace, conversation, slots } = scope
      const input = id => conversation.input.for(sessions.scope(id))
      const from = input(sessionId)
      try {
        // DSH 仅在导航仍有效且两边绑定都保留时调用。此时再读编辑器，包含等待期间的修改。
        await uiWorkspace.openWorkspace(workspace.workspaceId, target => {
          const rows = sessions.list.getSnapshot().byId
          if (!rows[sessionId]?.blank || !rows[target]?.blank || sessionSource(target)?.id !== sourceId) {
            throw new Error(t('draftChanged'))
          }
          // 官方 iframe 有自己的编辑器。不能把 DSH 草稿搬到用户看不到的输入栏。
          if (sessionSource(target)?.web || sessionSource(sessionId)?.web) return
          const source = from.state.getSnapshot()
          const destination = input(target).state.getSnapshot()
          if (!editable(source) || !editable(destination)) throw new Error(t('draftBusy'))
          if (!hasDraft(source)) return
          if (hasDraft(destination)) throw new Error(t('draftConflict'))
          // 沿用原生工作区切换的语义文档搬移和附件重新上传，避免直接写入纯文本丢失引用。
          slots.hostFace().factoryOf('conversation.content').inject(sessionId).moveDraft(target)
        }, { agentPreset: harnessPresetId(sourceId) })
      } catch (error) {
        from.notify('error', error.message)
      }
    },
    openWorkspace(open, workspaceId, adopt, options) {
      const current = currentSession()
      if (options?.agentPreset !== undefined || (current && !current.blank)) return open(workspaceId, adopt, options)
      const selected = sourceForSession(current?.id)
      const source = available(selected?.id) ? selected : choices[0]
      if (!source) return open(workspaceId, adopt, options)
      // 原生工作区选择会搬移输入。不同来源各自保有原草稿及附件。
      const moveDraft = current && sessionSource(current.id) !== source ? undefined : adopt
      return open(workspaceId, moveDraft, { ...options, agentPreset: harnessPresetId(source.id) })
    },
  }
}

/** 原生工作区选择与目录创建都走这个入口，显式调用继续优先使用自身的 preset。 */
export function installDraftWorkspaceNavigation(navigation, picker) {
  const original = navigation.openWorkspace
  function openWorkspace(...args) {
    return picker.openWorkspace(original.bind(this), ...args)
  }
  navigation.openWorkspace = openWorkspace
  return () => { if (navigation.openWorkspace === openWorkspace) navigation.openWorkspace = original }
}
