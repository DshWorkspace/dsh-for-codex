/** 将 Codex 的当前线程设置映射为 DSH 的模型选择，不回填历史请求。 */
export function modelSelectionOf({ modelProvider, model, reasoningEffort, serviceTier }) {
  if (!modelProvider || !model) return null
  return { provider: modelProvider, model, ...(reasoningEffort != null && { reasoningEffort }),
    ...(serviceTier !== undefined && { serviceTier: serviceTier ?? 'default' }) }
}

/** 模型与强度一起覆盖，速度独立。只选速度的草稿也要继续跟随 Profile 的模型。 */
export function withModelDefault(native, selection) {
  if (!selection) return native
  if (!selection.model) return native && { ...native, ...selection }
  if (selection.serviceTier === undefined && native?.serviceTier !== undefined) {
    return { ...selection, serviceTier: native.serviceTier }
  }
  return selection
}

/** 模型 ID 只在提供商的目录内唯一，设置页和会话菜单必须按同一组合查找。 */
export function selectedModelOption(catalog, selection) {
  return catalog?.groups.find(group => group.id === selection?.provider)?.models.find(item => item.id === selection.model)
}

/** 目录里的 id 是协议值。显式标准速度必须覆盖 Codex 配置中可能启用的加速。 */
export function serviceTierForModel(model, tier) {
  if (tier === undefined || tier === 'default') return tier
  return model?.serviceTiers?.some(option => option.id === tier) ? tier : 'default'
}

/** 切换 Codex 模型时，按目标模型的目录保留当前档位或采用目标默认档位。 */
export function reasoningEffortForModelSwitch(reasoning, currentEffort) {
  return reasoning?.efforts.some(level => level.id === currentEffort) ? currentEffort : reasoning?.defaultEffort
}

/** Profile 设置按 Codex 的默认提供商 ID 限定模型目录。 */
export function configuredModelGroup(catalog) {
  return catalog?.groups.find(group => group.id === catalog.default?.provider)
}
