import { createElement, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/src/client/directory.ts'
import { canResumeSession } from '../../shared/acp-history.js'
import { observe } from '../native-dsh/catalog.js'
import { combineSnapshots } from '../native-dsh/combine-snapshots.js'
import { replaceMethod } from '../native-dsh/replace-method.js'
import { adaptSlot } from '../native-dsh/slot-adapter.js'
import { acpModelGroup } from './model-options.js'

function canLoadOptions(state) {
  return state.acpManagement?.attached === false && canResumeSession(state.acpCapabilities)
}

/** ACP 目录由会话流更新。DSH 的 ModelDirectory 统一处理选中项、写入中状态和失败。 */
function modelDirectory(session, id, t) {
  const selection = observe(session.acpConfigOptions, options => {
    const group = acpModelGroup(options, id, t('recommended'))
    const next = group?.current == null ? null : { provider: id, model: group.current,
      ...(group.effortId && { reasoningEffort: group.reasoningEffort }) }
    return { group, next }
  })
  const ready = { status: 'ready', error: null }
  const read = createSnapshotStore(ready)
  let loading
  const catalog = {
    store: combineSnapshots([selection, read], ([{ group }, state]) => ({
      ...(group ? ready : state), value: { groups: group ? [group] : [], failures: [] },
    })),
    reasoningFor({ model }) {
      return selection.getSnapshot().group?.models.find(item => item.id === model)?.reasoning
    },
    load() {
      if (loading) return loading
      if (selection.getSnapshot().group || !canLoadOptions(session.getSnapshot())) return
      read.set({ status: 'loading', error: null })
      loading = session.loadConfigOptions().then(() => read.set(ready), error => {
        read.set({ status: 'error', error: error.message })
        throw error
      }).finally(() => { loading = undefined })
      return loading
    },
  }
  function select({ provider, model, reasoningEffort }) {
    const { group } = selection.getSnapshot()
    const target = group?.models.find(item => item.id === model)
    if (provider !== id || !target || (reasoningEffort !== undefined &&
      !target.reasoning?.efforts.some(item => item.id === reasoningEffort))) {
      return { ok: false, error: { code: 'acp/unavailable', message: t('unavailable') } }
    }
    if (model !== group.current) return session.setConfigOption(group.configId, model)
    if (group.effortId && reasoningEffort !== undefined && reasoningEffort !== group.reasoningEffort) {
      return session.setConfigOption(group.effortId, reasoningEffort)
    }
    return { ok: true }
  }
  return new ModelDirectory(select, id, () => undefined, catalog, selection, () => session.getSnapshot().blank)
}

function AcpPicker({ Native, ...props }) {
  const state = useSyncExternalStore(props.directory.subscribe, props.directory.getSnapshot)
  const lazy = props.useSession(canLoadOptions)
  if (!state.groups.length && !lazy && state.status === 'ready') return null
  return createElement(Native, props)
}

/** 输入栏、/model 和搜索共享绑定级目录。搜索插件的预热只读取快照，不触发 session/load。 */
export function installAcpModelPicker(scope, ownsSession) {
  const directories = scope.modelDirectories
  const original = directories.directoryFor
  const known = new WeakMap()
  const t = scope.locale.bind('harness.approval')
  scope.effect(() => replaceMethod(directories, 'directoryFor', function (id) {
    if (!ownsSession(id)) return original.call(this, id)
    const binding = scope.sessions.binding(id)
    if (!binding) throw new Error(t('unavailable'))
    if (!known.has(binding)) {
      const directory = modelDirectory(binding.session, id, t)
      known.set(binding, directory)
      binding.ctx.effect(() => () => directory.dispose())
    }
    return known.get(binding)
  }))
  adaptSlot(scope, 'conversation.input.model', () => true, (inject, Native) => ({
    inject(id, ...args) {
      const props = inject(id, ...args)
      if (!ownsSession(id)) return props
      return { ...props, acpModelSession: id, acpLoad: props.load, load: props.directory.getSnapshot }
    },
    component: ({ acpLoad, acpModelSession, ...props }) => acpLoad
      ? createElement(AcpPicker, { ...props, key: acpModelSession, Native, load: acpLoad })
      : createElement(Native, props),
  }))
}
