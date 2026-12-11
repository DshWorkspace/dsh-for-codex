import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

const agents = new Map()

/** 默认值随来源保存。选项目录只保留在内存里，防止将会话提供的其他配置写入浏览器。 */
export function acpDefaults(id) {
  if (!agents.has(id)) agents.set(id, {
    selections: createSnapshotStore({}, { persist: { name: 'dsh.acp.' + id + '.defaults' } }),
    options: createSnapshotStore([]),
  })
  return agents.get(id)
}

export function optionChoices(option) {
  return option.type === 'select' ? option.options.flatMap(item => item.options ?? [item]) : []
}

export function rememberAcpOptions(agentId, options) {
  const supported = options.filter(option => ['model', 'thought_level', 'mode'].includes(option.category)
    && option.type === 'select')
  if (!supported.length) return
  const directory = acpDefaults(agentId).options
  if (JSON.stringify(directory.getSnapshot()) !== JSON.stringify(supported)) directory.set(supported)
}
