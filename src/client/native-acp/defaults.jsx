import { Button, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, useSyncExternalStore } from 'react'
import { acpDefaults, optionChoices } from './defaults.js'

function DefaultOption({ option, selected, selections, t }) {
  const [open, setOpen] = useState(false)
  const items = [{ id: '', label: t('agentDefault') }, ...optionChoices(option).map(item => ({ id: item.value, label: item.name }))]
  const current = items.find(item => item.id === selected) ?? items[0]
  return <Menu open={open} onClose={() => setOpen(false)} portal autoFocus items={items}
    selectedId={current.id} onSelect={value => {
      setOpen(false)
      selections.update(next => {
        if (value) next[option.id] = value
        else delete next[option.id]
      })
    }}
    anchor={<Button size="sm" variant="outline" aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}>{option.name} · {current.label}</Button>} />
}

/** 展示实际打开过的 Agent 提供的选项，编辑时不会为读取配置而创建新的原生会话。 */
export function AcpDefaults({ agent, t }) {
  const { options, selections } = acpDefaults(agent.id)
  const available = useSyncExternalStore(options.subscribe, options.getSnapshot)
  const values = useSyncExternalStore(selections.subscribe, selections.getSnapshot)
  if (!available.length && !Object.keys(values).length) return null
  return <div>
    <p>{t('newSessionDefaults')}</p>
    {available.map(option => <DefaultOption key={option.id} option={option} selected={values[option.id]} selections={selections} t={t} />)}
    {Object.keys(values).length > 0 && <Button size="sm" variant="ghost" onClick={() => selections.set({})}>{t('agentDefault')}</Button>}
  </div>
}
