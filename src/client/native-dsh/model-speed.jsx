import { useRef, useState } from 'react'
import { Button, Menu, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import controls from '@deepseek-ai/dsh-client-ui-primitives/src/client/ZoomControls.module.css'

const locale = 'codex.speed'
const labels = {
  zh: {
    standard: '标准', follow: '跟随 Codex', speed: '速度 · {name}',
    enable: '开启 {name}（下轮生效，消耗更多额度）', disable: '{name} 已开启，点击切回标准速度',
    choose: '当前速度 · {name}。点击切换速度，加速会增加用量。',
  },
  en: {
    standard: 'Standard', follow: 'Follow Codex', speed: 'Speed · {name}',
    enable: 'Enable {name}. Uses more of your allowance from the next turn.',
    disable: '{name} is on. Switch to Standard.',
    choose: 'Current speed · {name}. Choose a speed. Faster speeds use more of your allowance.',
  },
}

/** 空心和实心共用同一轮廓，切换速度时保持图标尺寸和位置。 */
function Lightning({ active }) {
  return <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    <path d="M11.7 1.7 3.8 11h5.5l-1 7.3L16.2 9h-5.5z" strokeLinejoin="round" strokeWidth="1.5"
      stroke={active ? 'currentColor' : 'var(--dsw-alias-label-secondary)'} fill={active ? 'currentColor' : 'none'} />
  </svg>
}

/** 从模型选择器取得实时档位。只有一个加速选项时直接切换，多档时交给原生菜单。 */
export function installModelSpeed(ctx) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  return function ModelSpeed({ tiers, serviceTier, selectSpeed, locked }) {
    const [open, setOpen] = useState(false)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    const trigger = useRef(null)
    const active = tiers.find(tier => tier.id === serviceTier)
    const direct = tiers.length === 1
    const name = active?.name ?? t(serviceTier === 'default' ? 'standard' : 'follow')
    const hint = direct ? t(active ? 'disable' : 'enable', { name: tiers[0].name }) : t('choose', { name })

    async function choose(id) {
      if (locked || pending) return
      setOpen(false)
      setError('')
      // 保留键盘焦点，等待原生回执更新选择，失败时仍可直接重试。
      setPending(true)
      const result = await selectSpeed(id)
      setPending(false)
      if (!result.ok) setError(result.error.message)
    }

    const button = <Tooltip label={hint} side="top" delayMs={300} disabled={open || pending} portal>
      <Button ref={trigger} variant="ghost" size="sm" className={controls.zoomButton} disabled={locked} aria-disabled={locked || pending}
        aria-busy={pending} icon={<Lightning active={!!active} />}
        {...(direct
          ? { role: 'switch', 'aria-checked': !!active, 'aria-label': tiers[0].name }
          : { 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-label': t('speed', { name }) })}
        onClick={() => {
          if (direct) return choose(active ? 'default' : tiers[0].id)
          if (!pending) setOpen(value => !value)
        }} />
    </Tooltip>
    return <>
      {/* 不支持 CSS 锚点的浏览器使用原生就地菜单，避免浮层脱离按钮。 */}
      {direct ? button : <Menu open={open} anchor={button} selectedId={serviceTier} autoFocus side="top" align="end"
        portal={CSS.supports('left', 'anchor(left)')} onClose={() => setOpen(false)} onSelect={choose}
        items={[{ id: 'default', label: t('standard') }, ...tiers.map(tier => ({
          id: tier.id, label: <span title={tier.description}>{tier.name}</span>,
        }))]} />}
      {error && <Toast tone="error" text={error} anchor={trigger.current?.closest('[data-composer-card]')} onDone={() => setError('')} />}
    </>
  }
}
