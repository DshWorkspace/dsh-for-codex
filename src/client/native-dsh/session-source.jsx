import { useSyncExternalStore } from 'react'
import { replaceMethod } from './replace-method.js'
import { adaptSlot } from './slot-adapter.js'

const locale = 'codex.startup'
export const sessionLoadingCopy = {
  zh: { loading: '正在载入会话…' },
  en: { loading: 'Loading session…' },
}

/** 侧栏和标题栏共用原生复制动作。只转换该动作捕获的 ID，保留其他操作的来源路由。 */
function adaptSessionIdCopy(menus, sessionIdentity) {
  const register = menus.register.bind(menus)
  return replaceMethod(menus, 'register', entry => {
    if (entry.id !== 'session.id' || (entry.target !== 'session' && entry.target !== 'sessionHeader')) return register(entry)
    return register({
      ...entry,
      resolve(target, signal) {
        const { nativeId } = sessionIdentity(target.sessionId)
        return entry.resolve({ ...target, sessionId: nativeId }, signal)
      },
    })
  })
}

/** 工作区在控制器就绪后注册菜单，须先接入聚合页和独立 ACP 页的 ID 解析。 */
export function provideSessionSource(ctx, { sessions, workspaces, sessionIdentity }) {
  if (sessionIdentity) {
    ctx.effect(() => adaptSessionIdCopy(ctx.contextMenus, sessionIdentity))
    // 原生评分按 DSH 会话 ID 读写。外部回复跳过注入，避免悬停时用展示 ID 查询评分。
    adaptSlot(ctx, 'conversation.chat.assistant-actions', entry => entry.options.id === 'feedback', (inject, Native) => ({
      inject: (id, ...args) => sessionIdentity(id).sourceId === 'dsh' ? inject(id, ...args) : { skipNative: true },
      component: ({ skipNative, ...props }) => skipNative ? null : <Native {...props} />,
    }))
  }
  ctx.provide('sessions', sessions)
  ctx.provide('workspaces', workspaces)
}

/** 插件启动结束后，沿用 DSH 样式显示首次会话的载入状态。 */
export function installStartupPage(ctx, startupReady) {
  const boot = document.querySelector('#root > [data-dsh-boot]')
  const card = boot?.firstElementChild?.cloneNode(true)
  const spinner = card?.querySelector('[data-dsh-boot-spinner]')
  const hint = spinner?.nextElementSibling
  if (!hint) return

  // 会话读取没有进度百分比，转圈沿用 DSH 的默认弧长。
  spinner.style.removeProperty('--dsh-boot-arc')
  ctx.effect(() => ctx.locale.register(locale, sessionLoadingCopy))
  const t = ctx.locale.bind(locale)
  const subscribe = listener => ctx.locale.subscribe(listener)

  function SessionLoadingPage() {
    const label = useSyncExternalStore(subscribe, () => t('loading'))
    return <div className={boot.className} data-codex-session-loading role="status" ref={element => {
      if (!element) return
      hint.textContent = label
      if (card.parentElement !== element) element.append(card)
    }} />
  }

  ctx.inject(['uiWorkspace', 'layout'], scope => adaptSlot(scope, 'root', entry => Boolean(entry.children?.main), (inject, Layout) => ({
    inject,
    component: function StartupLayout(props) {
      const ready = useSyncExternalStore(startupReady.subscribe, startupReady.getSnapshot)
      return ready ? <Layout {...props} /> : <SessionLoadingPage />
    },
  })))
}
