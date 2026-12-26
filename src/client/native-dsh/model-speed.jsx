import { useState } from 'react'
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import css from '@deepseek-ai/dsh-client-ui-model-selection/src/client/ModelSelect.module.css'

const locale = 'codex.speed'
const key = 'codex-speed'
const labels = {
  zh: { speed: '速度', standard: '标准', follow: '跟随 Codex', usage: '加速会增加用量，从下一轮起生效。' },
  en: { speed: 'Speed', standard: 'Standard', follow: 'Follow Codex', usage: 'Faster speeds use more of your allowance, starting with the next turn.' },
}

function SpeedOption({ speedModel, serviceTier, t, locked, openPane }) {
  if (!speedModel?.serviceTiers?.length) return null
  const speed = speedModel.serviceTiers.find(tier => tier.id === serviceTier)
  return <button type="button" role="menuitem" className={css.cell} disabled={locked} data-model-menu-pane={key}
    onClick={() => openPane({ key, title: t('speed') })}>
    <span className={css.cellLabel}>{t('speed')}</span>
    <span className={css.cellValue}>{speed?.name ?? t(serviceTier === 'default' ? 'standard' : 'follow')}</span>
    <IconChevronRightOutlineRegular className={css.cellChevron} />
  </button>
}

function SpeedPane({ speedModel, serviceTier, t, selectSpeed, locked, reportFailure, dismiss }) {
  const [pending, setPending] = useState()
  if (!speedModel?.serviceTiers?.length) return null
  const options = [{ id: 'default', name: t('standard') }, ...speedModel.serviceTiers]
  async function choose(id) {
    // 请求期间保留按钮焦点。原生 disabled 会让焦点落到页面，失败后无法按 Esc 或重试。
    if (pending) return
    setPending(id)
    const result = await selectSpeed(id)
    if (result.ok) dismiss()
    else {
      setPending(undefined)
      reportFailure(result.error.message)
    }
  }
  return <>
    {options.map(({ id, name, description }) => <button key={id} type="button" className={css.option}
      role="menuitemradio" aria-checked={id === serviceTier} title={description}
      autoFocus={id === (serviceTier ?? 'default')} disabled={locked} aria-disabled={locked || !!pending} onClick={() => void choose(id)}>
      <span className={css.optionCopy}><span className={css.modelName}>{name}</span></span>
      <span className={css.check}>{pending === id ? <StateDot state="ongoing" />
        : id === serviceTier ? <IconCheckOutlineRegular /> : null}</span>
    </button>)}
    <div className={css.status}>{t('usage')}</div>
  </>
}

/** 复用 DSH 的两级模型菜单。其他来源没有 Codex 的速度目录，不显示入口。 */
export function installModelSpeed(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const options = 'conversation.input.model.options'
  const pane = 'conversation.input.model.pane'
  ctx.slots.inject(options, () => ctx.slots.register({ name: options, id: key, locale }, SpeedOption))
  ctx.slots.inject(pane, () => ctx.slots.register({ name: pane, key, locale }, SpeedPane))
}
