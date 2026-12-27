import { optionChoices } from '../../../shared/acp-presets.js'
import { AcpHostError } from '../errors.mjs'

const modelKey = model => model && model.providerID + '/' + model.id

// 命令与技能共用斜杠菜单。同名时遵循命令入口，技能 ID 留在 Host，绝不发送技能正文和磁盘路径。
function commandDirectory(commands, entries) {
  const available = new Map([['compact', { name: 'compact' }]])
  const skills = new Map()
  for (const { name, description } of commands) {
    if (!available.has(name)) available.set(name, { name, description, input: { hint: '' } })
  }
  for (const { name, description, id } of entries) {
    if (available.has(name)) continue
    available.set(name, { name, description, skill: true, input: { hint: '' } })
    skills.set(name, id)
  }
  return { availableCommands: [...available.values()], skills }
}

/** 每个工作目录有独立的模型、Agent 和命令目录。打开会话只读取当前选择，默认模型由 OpenCode 决定。 */
export async function openCodeOptions(client, info, signal) {
  signal.throwIfAborted()
  const location = { directory: info.location.directory }
  const [{ data: models }, { data: agents }, { data: commands }, { data: skills }, fallback] = await Promise.all([
    client.model.list({ location }, { signal }),
    client.agent.list({ location }, { signal }),
    client.command.list({ location }, { signal }),
    client.skill.list({ location }, { signal }),
    info.model ? undefined : client.model.default({ location }, { signal }),
  ])
  signal.throwIfAborted()
  const sessionID = info.id
  let agent = info.agent
  let selected = info.model ?? fallback?.data
  // id 是 OpenCode 的模型别名，可能本身含有斜杠。modelID 是提供商实际调用的模型，不能用于切换。
  const catalog = new Map(models.filter(model => model.enabled && (!model.type || model.type === 'chat'))
    .map(model => [modelKey(model), model]))
  const modelOptions = Array.from(catalog, ([value, model]) => ({
    value, name: model.name || model.id, description: value,
  }))
  const modes = agents.filter(item => !item.hidden && ['primary', 'all'].includes(item.mode))
    .map(({ id, name, description }) => ({ value: id, name: name || id, description }))

  function options() {
    const result = []
    const current = modelKey(selected)
    if (modelOptions.length) result.push({ type: 'select', category: 'model', id: 'model', name: 'Model',
      currentValue: current, options: modelOptions })
    const model = catalog.get(current)
    if (model?.variants.length) {
      const variants = model.variants.map(({ id }) => ({ value: id, name: id }))
      const preset = variants.find(item => item.value === model.experimental?.defaultVariant)
      // 未显式配置档位时，原生消息通常记为 default，它不会出现在可选变体表里。
      // 仍要能从手动选择切回模型默认值。
      if (!variants.some(row => row.value === 'default')) variants.unshift({ value: 'default', name: 'default' })
      result.push({ type: 'select', category: 'thought_level', id: 'variant', name: 'Variant',
        currentValue: selected.variant ?? preset?.value ?? 'default', options: variants })
    }
    if (modes.length) result.push({ type: 'select', category: 'mode', id: 'mode', name: 'Agent',
      currentValue: agent, options: modes })
    return result
  }

  async function configure(configId, value) {
    signal.throwIfAborted()
    const option = options().find(item => item.id === configId)
    if (!option || !optionChoices(option).some(item => item.value === value)) {
      throw new AcpHostError('此 OpenCode 会话没有对应的选项。', 409)
    }
    try {
      if (configId === 'mode') {
        await client.session.switchAgent({ sessionID, agent: value }, { signal })
        agent = value
      } else {
        const { providerID, id } = configId === 'model' ? catalog.get(value) : selected
        // 变体随模型一起写入。不能把上一模型的档位或目录中的请求头传入新模型。
        const model = { providerID, id, ...(configId === 'variant' && { variant: value }) }
        await client.session.switchModel({ sessionID, model }, { signal })
        selected = model
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error._tag === 'InvalidRequestError') throw new AcpHostError('OpenCode 未接受此选项，请重新选择。', 409)
      throw new AcpHostError('未能确认 OpenCode 选项变更，请核对原生会话。', 503)
    }
    return { configOptions: options() }
  }
  return { configOptions: options(), ...commandDirectory(commands, skills), configure }
}
