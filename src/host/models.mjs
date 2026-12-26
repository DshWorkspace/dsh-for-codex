import { setTimeout as delay } from 'node:timers/promises'
import { json } from './json-route.mjs'
import { createCodexCapabilityRoute, invalidCapabilityRequest } from './codex-capability-route.mjs'
import { CodexRpcError, readCodexPages, withCodexReader } from './app-server.mjs'
import { modelSelectionOf, reasoningEffortForModelSwitch, selectedModelOption, serviceTierForModel, withModelDefault } from '../shared/model-selection.js'

/** 目录和模型核对均沿用同一提供商的原生分页与可见性规则。 */
export async function readVisibleProviderModels(request, provider) {
  const rows = await readCodexPages(cursor => request('model/list', {
    modelProvider: provider, limit: 100, ...(cursor != null && { cursor }),
  }))
  return rows.filter(model => !model.hidden)
}

/** 目录和依目录执行的拟标题使用相同的模型与档位表示。 */
export function codexModelOption(model, features) {
  const serviceTiers = model.serviceTiers?.filter(({ id }) => id !== 'default'
    && (id !== 'priority' || features?.fast_mode !== false) && (id !== 'ultrafast' || features?.ultrafast_mode !== false))
  return {
    id: model.model,
    name: model.displayName,
    description: model.description,
    ...(serviceTiers?.length && { serviceTiers, ...(model.defaultServiceTier && { defaultServiceTier: model.defaultServiceTier }) }),
    reasoning: model.supportedReasoningEfforts?.length ? {
      defaultEffort: model.defaultReasoningEffort,
      efforts: model.supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({
        id: reasoningEffort, name: reasoningEffort, description,
      })),
    } : undefined,
  }
}

/** 用 Codex 各 provider 自己的模型列表为 DSH 选择器供应可用等级。 */
export async function readModelCatalog(request, cwd) {
  const [{ data: providers, defaultProviderId }, settings] = await Promise.all([
    request('modelProvider/list', {}),
    request('config/read', { ...(cwd && { cwd }), includeLayers: false }).catch(error => {
      if (error instanceof CodexRpcError && error.code === -32601) return null
      throw error
    }),
  ])
  const config = settings?.config
  const catalogs = await Promise.all(providers.map(async ({ id, name }) => {
    try {
      const visible = await readVisibleProviderModels(request, id)
      return {
        group: { id, name, models: visible.map(model => codexModelOption(model, config?.features)) },
        defaultModel: visible.find(model => model.isDefault) ?? visible[0],
      }
    } catch (error) {
      return { failure: { id, name, message: error.message } }
    }
  }))
  const groups = catalogs.flatMap(({ group }) => group?.models.length ? [group] : [])
  const failures = catalogs.flatMap(({ failure }) => failure ? [failure] : [])
  const provider = config?.model_provider ?? defaultProviderId
  const defaultCatalog = catalogs.find(value => value.group?.id === provider && value.defaultModel)
    ?? catalogs.find(value => value.defaultModel)
  if (!defaultCatalog) throw new Error(failures[0]?.message ?? 'Codex 暂未返回可用模型。')
  const model = config?.model ?? defaultCatalog.defaultModel.model
  const modelProvider = config?.model ? provider ?? defaultCatalog.group.id : defaultCatalog.group.id
  const modelInfo = selectedModelOption({ groups }, { provider: modelProvider, model })
  // config.toml 接受 fast 别名，App Server 的档位 ID 和设置通知使用 priority。
  const configuredTier = config?.service_tier === 'fast' ? 'priority' : config?.service_tier
  return {
    default: modelSelectionOf({ modelProvider, model,
      serviceTier: serviceTierForModel(modelInfo, configuredTier ?? modelInfo?.defaultServiceTier
        ?? (modelInfo?.serviceTiers?.length ? 'default' : undefined)),
      reasoningEffort: config?.model_reasoning_effort ?? modelInfo?.reasoning?.defaultEffort }),
    groups, failures, routableProviders: groups.map(group => group.id),
  }
}

function unavailable(message) {
  return new CodexRpcError({ code: -32600, message, data: { reason: 'modelSelectionUnavailable' } })
}

/** 校验提交模型。已有线程必须保持原生 provider，新线程使用提交的 provider。 */
export function validateModelDraft(thread, draft) {
  if (draft === undefined) return
  const speedOnly = draft?.serviceTier !== undefined && draft.provider === undefined
    && draft.model === undefined && draft.reasoningEffort === undefined
  if (!draft || (!speedOnly && (typeof draft.provider !== 'string' || !draft.provider.trim()
    || typeof draft.model !== 'string' || !draft.model.trim()))
    || (draft.serviceTier !== undefined && (typeof draft.serviceTier !== 'string' || !draft.serviceTier.trim()))
    || (draft.reasoningEffort !== undefined && typeof draft.reasoningEffort !== 'string')) {
    throw new CodexRpcError({ code: -32602, message: '无效的草稿模型设置。' })
  }
  if (thread && !speedOnly && thread.modelProvider !== draft.provider) throw unavailable('会话的模型提供商已变化。')
}

/** 提交只覆盖手选项。Profile 可能面向另一个模型，按实际目标检查加速档位。 */
export async function submissionModel(request, preference, draft, thread, cwd = thread?.cwd) {
  const selection = draft ? withModelDefault(preference ?? {}, draft) : preference
  const tier = selection?.serviceTier
  if (!tier || tier === 'default') return selection
  const provider = selection.provider ?? thread?.modelProvider
  const model = selection.model ?? thread?.model
  let option
  if (provider && model) {
    const [rows, settings] = await Promise.all([
      readVisibleProviderModels(request, provider),
      request('config/read', { ...(cwd && { cwd }), includeLayers: false }),
    ])
    const row = rows.find(row => row.model === model)
    if (row) option = codexModelOption(row, settings.config?.features)
  } else {
    const catalog = await readModelCatalog(request, cwd)
    option = selectedModelOption(catalog, { provider: provider ?? catalog.default.provider, model: model ?? catalog.default.model })
  }
  if (serviceTierForModel(option, tier) === tier) return selection
  if (draft?.serviceTier) throw unavailable('当前模型不支持所选速度，请重新选择。')
  return { ...selection, serviceTier: 'default' }
}

/** 保存 Profile 的默认设置。只覆盖强度或速度时以 Codex 当前模型核对可用档位。 */
export function createModelDefaultRoute(socketPath, ownerSignal, preference) {
  const read = async () => ({ selection: await preference.get() })
  return createCodexCapabilityRoute('model-default', ownerSignal, read, async ({ selection }, signal) => {
    if (selection === undefined) throw invalidCapabilityRequest('缺少默认模型设置。')
    if (selection === null) {
      signal.throwIfAborted()
      await preference.update(() => null)
      return { selection: null }
    }
    const followModel = selection.model === undefined && selection.provider === undefined
    if (!followModel || selection.reasoningEffort === undefined) validateModelDraft(undefined, selection)
    const catalog = await withCodexReader(socketPath, signal, readModelCatalog)
    const native = catalog.default
    const { provider, model } = followModel ? native : selection
    const { reasoningEffort, serviceTier } = selection
    const option = selectedModelOption(catalog, followModel ? native : selection)
    if (!option || (reasoningEffort !== undefined && !option.reasoning?.efforts.some(effort => effort.id === reasoningEffort))) {
      throw invalidCapabilityRequest('所选默认模型或思考强度不在 Codex 目录中。')
    }
    if (serviceTierForModel(option, serviceTier) !== serviceTier) {
      throw invalidCapabilityRequest('当前默认模型不支持所选速度。')
    }
    const selected = await preference.update(previous => {
      signal.throwIfAborted()
      if (followModel) return { ...(reasoningEffort !== undefined && { reasoningEffort }),
        ...(serviceTier !== undefined && { serviceTier }) }
      const effort = reasoningEffort ?? reasoningEffortForModelSwitch(option.reasoning, previous?.reasoningEffort ?? native.reasoningEffort)
      return modelSelectionOf({ modelProvider: provider, model, reasoningEffort: effort, serviceTier })
    })
    return { selection: selected }
  }, () => json({ error: '无法读取或保存默认模型设置。' }, 503))
}

/** 已加载会话直接应用设置。随消息提交时，等原生确认后再允许发送。 */
export async function updateModelSelection(request, { threadId, provider, model, reasoningEffort, serviceTier }, signal, runtime, readDraftSettings) {
  const thread = runtime ?? (await request('thread/read', { threadId })).thread
  if (model) validateModelDraft(thread, { provider, model, reasoningEffort })
  if (thread.status?.type === 'notLoaded' || thread.canAcceptDirectInput === false || thread.archived) {
    throw unavailable('此会话当前无法保存模型设置。')
  }
  const matches = selection => selection && (!model || (selection.provider === provider && selection.model === model))
    && (!reasoningEffort || selection.reasoningEffort === reasoningEffort)
    && (serviceTier === undefined || selection.serviceTier === serviceTier)
  // thread/read 没有速度。只有明确应用速度时才热附加，空白线程沿用创建连接上的设置快照。
  async function readSpeedSelection() {
    const settings = readDraftSettings?.(threadId) ?? await request('thread/resume', { threadId, excludeTurns: true })
      .catch(error => {
        if (!(error instanceof CodexRpcError && !thread.preview && error.message.includes('no rollout found'))) throw error
      })
    if (settings) return modelSelectionOf({ ...(settings.thread ?? thread), ...settings,
      ...(settings.effort !== undefined && { reasoningEffort: settings.effort }) })
  }
  const previous = serviceTier !== undefined && thread.serviceTier === undefined
    ? await readSpeedSelection() : modelSelectionOf(thread)
  if ((signal || serviceTier !== undefined) && matches(previous)) return { selection: previous }

  // 只修改指定项，避免把并发修改前的模型或强度写回。
  await request('thread/settings/update', { threadId, ...(model && { model }), ...(reasoningEffort && { effort: reasoningEffort }),
    ...(serviceTier !== undefined && { serviceTier }) })
  // 某些版本先确认排队。等待草稿设置生效时，不能用旧设置开始下一轮。
  const deadline = performance.now() + 2_000
  do {
    const updated = serviceTier === undefined && await request('thread/read', { threadId }).catch(() => null)
    const selection = serviceTier === undefined ? updated && modelSelectionOf(updated.thread) : await readSpeedSelection()
    if (matches(selection)) return { selection }
    // 其他客户端创建的空线程在首轮前没有 rollout，原生更新已完成但无法热附加。
    if (serviceTier !== undefined && !previous && !selection) return { selection: modelSelectionOf({
      ...thread, model: model ?? thread.model, reasoningEffort: reasoningEffort ?? thread.reasoningEffort, serviceTier,
    }) }
    if (!signal) return {}
    if (serviceTier === undefined && (!updated || updated.thread.status?.type === 'notLoaded')) break
    await delay(50, undefined, { signal })
  } while (performance.now() < deadline)
  throw unavailable('Codex 尚未确认模型设置，消息未提交。')
}
