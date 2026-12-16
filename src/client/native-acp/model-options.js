/** ACP 按会话提供模型，搜索、输入选项和 /model 使用同一组选项值。 */
export function optionChoices(option) {
  return option.type === 'select' ? option.options.flatMap(item => item.options ?? [item]) : []
}

export function acpModelGroup(options, id) {
  const option = options.find(item => item.category === 'model' || item.id === 'model')
  if (!option) return
  return { id, name: option.name, configId: option.id, current: option.currentValue,
    models: optionChoices(option).map(item => ({ id: item.value, name: item.name })) }
}
