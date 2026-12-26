import { createElement, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import conversation from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { ModelCatalogDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/src/client/catalog.ts'
import { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/src/client/directory.ts'
import { reasoningEffortForModelSwitch, selectedModelOption, serviceTierForModel, withModelDefault } from '../../shared/model-selection.js'
import { readPage, writeThreadAction } from '../api.js'
import { remoteFailure } from './catalog.js'
import { installModelDefaultSettings } from './model-default-settings.jsx'
import { installModelSpeed } from './model-speed.jsx'
import { replaceMethod } from './replace-method.js'
import { adaptSlot } from './slot-adapter.js'
import { codexNativeSessionId } from './codex-session-id.js'

const modelSlot = 'conversation.input.model'

function canChangeModel({ live, subagent, canAcceptDirectInput }) {
  return !subagent && canAcceptDirectInput !== false
    && live.mode !== 'connecting' && live.mode !== 'disconnected'
    && ['notLoaded', 'idle', 'active'].includes(live.status?.type)
}

function filterDirectory(directory, session) {
  let source
  let lastEditable, lastDraft, lastSelection
  let visible
  return {
    subscribe(listener) {
      const fromDirectory = directory.subscribe(listener)
      const fromSession = session.subscribe(listener)
      const fromDraft = session.modelDraft.subscribe(listener)
      const fromModel = session.projections.faceOf('modelSelection').subscribe(listener)
      return () => { fromDirectory(); fromSession(); fromDraft(); fromModel() }
    },
    getSnapshot() {
      const catalog = directory.getSnapshot()
      const editable = canChangeModel(session.getSnapshot())
      const saved = session.projections.faceOf('modelSelection').getSnapshot()?.next
      const draft = editable ? session.modelDraft.getSnapshot() : undefined
      if (catalog !== source || editable !== lastEditable || saved !== lastSelection || draft !== lastDraft) {
        source = catalog
        lastEditable = editable
        lastSelection = saved
        lastDraft = draft
        let current = withModelDefault(saved ?? (editable ? catalog.current : null), draft)
        const provider = current?.provider
        let groups = catalog.groups.filter(group => group.id === provider)
        if (current && (!editable || !groups.some(group => group.models.some(model => model.id === current.model)))) {
          const group = groups[0]
          const existing = group?.models.find(model => model.id === current.model)
          const selected = { id: current.model, name: existing?.name ?? current.model }
          groups = [{ id: provider, name: group?.name ?? provider, models: editable ? [selected, ...group?.models ?? []] : [selected] }]
        }
        const option = groups[0]?.models.find(model => model.id === current?.model)
        if (option && current?.serviceTier) {
          const speed = serviceTierForModel(option, current.serviceTier)
          if (speed !== current.serviceTier) current = { ...current, serviceTier: speed }
        }
        visible = { ...catalog, current, groups, retainedEffort: editable ? catalog.retainedEffort : saved?.reasoningEffort,
          failures: catalog.failures.filter(failure => failure.id === provider) }
      }
      return visible
    },
  }
}

/** 复用 DSH 模型菜单，目录和会话设置均来自 Codex。 */
export function installModelPicker(ctx, signal, aggregate = false) {
  const threadIdOf = aggregate ? codexNativeSessionId : id => id
  const modelCatalog = createSnapshotStore({ value: null, error: '' })
  let pendingCatalog
  // 设置切页不应取消输入栏或其他设置行正在等待的全局目录。
  function loadModelCatalog() {
    pendingCatalog ??= readPage('models', {}, signal).then(value => {
      if (!signal.aborted) modelCatalog.set({ value, error: '' })
      return { ok: true, value }
    }, error => {
      if (!signal.aborted) modelCatalog.update(state => { state.error = error.message })
      return { ok: false, error: remoteFailure(error.message) }
    }).finally(() => { pendingCatalog = undefined })
    return pendingCatalog
  }
  installModelDefaultSettings(ctx, signal, modelCatalog, loadModelCatalog)
  const ModelSpeed = installModelSpeed(ctx)
  async function selectModel(sessions, { sessionId, provider, model, reasoningEffort, serviceTier }) {
    const session = sessions.binding(sessionId)?.session
    const state = session?.getSnapshot()
    if (!state || !canChangeModel(state)) {
      return { ok: false, error: remoteFailure('此会话当前无法选择模型。') }
    }
    const draft = session.modelDraft.getSnapshot()
    const choice = serviceTier !== undefined ? { serviceTier } : { provider, model, reasoningEffort }
    const catalog = modelCatalog.getSnapshot().value
    const option = model && selectedModelOption(catalog, choice)
    const native = session.nativeModelSelection?.()
    const projection = session.projections.faceOf('modelSelection')
    const before = projection.getSnapshot()
    // 输入栏可能已预览 Profile 的下轮模型。只有新模型支持的速度随下次提交一起生效。
    const pendingModel = serviceTier && native && native.model !== before?.next?.model
      && serviceTierForModel(selectedModelOption(catalog, native), serviceTier) !== serviceTier
    const editingSpeedDraft = draft && (draft.serviceTier || serviceTier)
    if (state.localDraft || state.archived || state.live.status.type === 'notLoaded' || editingSpeedDraft || pendingModel) {
      const selected = withModelDefault(draft ?? {}, choice)
      if (option && selected.serviceTier) selected.serviceTier = serviceTierForModel(option, selected.serviceTier)
      session.modelDraft.set(selected)
      return { ok: true, value: { selected } }
    }
    try {
      // Codex 切换模型时会保留旧速度，即使新模型没有这个档位。
      const previousSpeed = native?.serviceTier ?? before?.next?.serviceTier
      if (option && (native?.model ?? before?.next?.model) !== model && serviceTierForModel(option, previousSpeed) !== previousSpeed) {
        choice.serviceTier = 'default'
      }
      const { selection, modelDefault } = await writeThreadAction({ action: 'model', threadId: threadIdOf(sessionId), ...choice }, signal)
      session.modelDraft.clear(draft)
      if (selection && sessions.binding(sessionId)?.session === session && projection.getSnapshot() === before) {
        session.publishModel(selection, modelDefault ?? null)
      }
      return { ok: true, value: { selected: selection } }
    } catch (error) {
      return { ok: false, error: remoteFailure(error.message) }
    }
  }

  // Codex 与 DSH 各自复用原生目录控制器，避免 Codex 菜单污染 DSH 的宿主目录。
  const codexCatalog = aggregate
    ? new ModelCatalogDirectory({ remote: { models: { catalog: loadModelCatalog } } })
    : undefined
  const codexDirectories = new Map()
  if (aggregate) {
    ctx.on('connection/reset', () => {
      codexCatalog.resetGeneration()
      for (const directory of codexDirectories.values()) directory.resetConnected()
    })
  } else {
    ctx.inject(['remote', 'remote.models', 'remote.session', 'sessions'], scope => {
      scope.effect(() => {
        const restoreCatalog = replaceMethod(scope.remote.models, 'catalog', loadModelCatalog)
        const restoreSelect = replaceMethod(scope.remote.session, 'selectModel', input => selectModel(scope.sessions, input))
        return () => { restoreSelect(); restoreCatalog() }
      })
    })
  }

  function codexDirectory(binding, sessions, sessionId, available) {
    const existing = codexDirectories.get(binding)
    if (existing) return existing
    const { session } = binding
    const directory = new ModelDirectory(selection => selectModel(sessions, { sessionId, ...selection }),
      sessionId, () => sessions.subagentAddress(sessionId), codexCatalog,
      session.projections.faceOf('modelSelection'), () => session.getSnapshot().blank)
    codexDirectories.set(binding, directory)
    binding.ctx.effect(() => () => {
      directory.dispose()
      codexDirectories.delete(binding)
    })
    if (available) void directory.load().catch(() => { /* 由原生选择菜单展示错误。 */ })
    return directory
  }

  ctx.inject(['commandUi'], scope => {
    scope.effect(() => {
      const commands = scope.commandUi
      const register = commands.register.bind(commands)
      // 原生 /model 的菜单使用 DSH 目录，Codex 继续使用输入栏中的模型入口。
      return replaceMethod(commands, 'register', command => {
        if (command.name !== 'model') return register(command)
        if (!aggregate) return () => {}
        return register({ ...command,
          available: session => threadIdOf(session.sessionId) === undefined && command.available(session),
        })
      })
    })
  })

  ctx.inject(['sessions'], scope => adaptSlot(scope, modelSlot, () => true, (inject, NativePicker) => {
    const picker = (sessionId, ...args) => {
      const original = inject(sessionId, ...args)
      if (threadIdOf(sessionId) === undefined) return original
      const binding = scope.sessions.binding(sessionId)
      if (!binding) return original
      const codex = aggregate && codexDirectory(binding, scope.sessions, sessionId, original.available)
      const directory = filterDirectory(codex ? codex.store : original.directory, binding.session)
      const select = selection => codex ? codex.select(selection) : original.select(selection)
      return { ...original, directory,
        ...(aggregate && { codexModelPicker: true }),
        selectSpeed: serviceTier => selectModel(scope.sessions, { sessionId, serviceTier }),
        ...(codex && { load: () => codex.load().catch(() => { /* 由原生选择菜单展示错误。 */ }) }),
        select: selection => {
          const { current, groups } = directory.getSnapshot()
          if (selection.reasoningEffort !== undefined || (current?.provider === selection.provider && current.model === selection.model)) {
            return select(selection)
          }
          const models = groups.find(group => group.id === selection.provider)?.models
          const currentEffort = current?.reasoningEffort ?? models?.find(model => model.id === current?.model)?.reasoning?.defaultEffort
          const reasoning = models?.find(model => model.id === selection.model)?.reasoning
          const reasoningEffort = reasoningEffortForModelSwitch(reasoning, currentEffort)
          return select({ ...selection, ...(reasoningEffort != null && { reasoningEffort }) })
        },
      }
    }
    function CodexPicker({ selectSpeed, ...props }) {
      const editable = props.useSession(canChangeModel)
      const directory = useSyncExternalStore(props.directory.subscribe, props.directory.getSnapshot)
      const { current, pending } = directory
      const tiers = selectedModelOption(directory, current)?.serviceTiers
      const locked = props.locked || !editable
      if (!props.available) return null
      // 模型按钮自带文字留白。复用会话操作组的紧凑间距，避免再叠加工具栏的组间距。
      return createElement('div', { className: conversation.headerActions },
        tiers?.length ? createElement(ModelSpeed, {
          key: `${props.sessionId}:${current.provider}:${current.model}`,
          tiers, serviceTier: current.serviceTier, selectSpeed, locked: locked || !!pending,
        }) : null,
        createElement(NativePicker, { ...props, locked }))
    }
    const Picker = aggregate ? function HarnessPicker({ codexModelPicker, ...props }) {
      return createElement(codexModelPicker ? CodexPicker : NativePicker, props)
    } : CodexPicker
    return { inject: picker, component: Picker }
  }))
  return { modelCatalog, loadModelCatalog }
}
