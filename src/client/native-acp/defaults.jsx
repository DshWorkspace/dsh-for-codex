import { Button, Menu, RiskConfirmation } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, useSyncExternalStore } from 'react'
import { optionChoices } from '../../shared/acp-presets.js'
import { acpDefaults } from './defaults.js'
import { permissionChoices } from './permissions.jsx'

function DefaultOption({ option, selected, selections, t }) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const choices = option.permissionAgent ? permissionChoices(option, t)
    : optionChoices(option).map(item => ({ id: item.value, name: item.name }))
  const items = [{ id: '', label: t('agentDefault') }, ...choices.map(item => ({ id: item.id, label: item.name }))]
  const current = items.find(item => item.id === selected) ?? (selected
    ? { label: t(option.permissionAgent ? 'permissionUnavailable' : 'optionUnavailable') } : items[0])
  const risk = choices.find(item => item.id === pending && item.risk)
  function apply(value) {
    setPending(null)
    selections.update(next => {
      if (value) next[option.id] = value
      else delete next[option.id]
    })
  }
  return <>
    <Menu open={open} onClose={() => setOpen(false)} portal autoFocus items={items}
      selectedId={current.id} onSelect={value => {
        setOpen(false)
        if (value === selected) return
        if (!choices.some(item => item.id === value && item.risk)) return apply(value)
        setAcknowledged(false)
        setPending(value)
      }}
      anchor={<Button size="sm" variant="outline" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(!open)}>{option.permissionAgent ? t('permissionName') : option.name} · {current.label}</Button>} />
    {risk && <RiskConfirmation open title={t('permissionConfirm', { name: risk.name })}
      description={t('defaultRisk', { help: risk.description })} acknowledgeLabel={t('permissionAcknowledge')}
      cancelLabel={t('cancel')} closeLabel={t('permissionClose')} confirmLabel={t('permissionEnable')}
      acknowledged={acknowledged} onAcknowledgedChange={setAcknowledged}
      onCancel={() => setPending(null)} onConfirm={() => apply(risk.id)} />}
  </>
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
