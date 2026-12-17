import { optionChoices } from '../../shared/acp-presets.js'

export function acpModelGroup(options, id) {
  const option = options.find(item => item.category === 'model' || item.id === 'model')
  if (!option) return
  return { id, name: option.name, configId: option.id, current: option.currentValue,
    models: optionChoices(option).map(item => ({ id: item.value, name: item.name })) }
}
