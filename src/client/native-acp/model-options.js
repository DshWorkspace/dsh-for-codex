import { optionChoices } from '../../shared/acp-presets.js'

export function acpModelGroup(options, id, recommended) {
  const option = options.find(item => item.type === 'select' && (item.category === 'model' || item.id === 'model'))
  if (!option) return
  const choices = item => optionChoices(item).map(({ value, name, description }) => ({
    id: value, name: recommended && value === item._meta?.jetbrains?.air?.recommendedValue
      ? name + ' · ' + recommended : name, description,
  }))
  const models = choices(option)
  const group = { id, name: option.name, configId: option.id, current: option.currentValue, models }
  // ACP 的思考档位只对当前模型有效。缺少当前值时保留独立选项，避免显示并不存在的默认档。
  const current = models.find(model => model.id === group.current)
  const effort = options.find(item => item.type === 'select' && item.category === 'thought_level')
  if (current && effort?.currentValue != null) {
    current.reasoning = { defaultEffort: effort.currentValue, efforts: choices(effort) }
    group.effortId = effort.id
    group.reasoningEffort = effort.currentValue
  }
  return group
}
