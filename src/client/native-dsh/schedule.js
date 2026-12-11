import { apply, inject } from '../../../forks/dsh-schedule-for-codex/client/index.ts'
import { codexSchedulePath } from '../../shared/schedule-for-codex.js'
import { scheduleRequests } from './schedule-routing.js'
import { replaceMethod } from './replace-method.js'
import { watchSubscription } from '../web-subscriptions.js'

/** 共存聚合沿用 DSH 已安装的任务页，其他页面装配同一版管理组件。 */
export function installCodexSchedule(ctx, signal, open, native = false) {
  const endpoint = new URL(codexSchedulePath.slice(1), document.baseURI)
  async function request(method, params) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }), signal,
    })
    return response.json()
  }
  function subscribe(listener) {
    const controller = new AbortController()
    watchSubscription(open, 'schedule', '', AbortSignal.any([signal, controller.signal]), listener)
    return () => controller.abort()
  }
  if (!native) return ctx.inject(inject, scope => apply(scope, { request: scheduleRequests(request), subscribe }))
  ctx.inject(['remote.schedule', 'slots'], scope => scope.effect(() => {
    const schedule = scope.remote.schedule
    const methods = ['catalog', 'create', 'edit', 'run', 'history', 'deleteInactive']
    const original = Object.fromEntries(methods.map(method => [method, schedule[method].bind(schedule)]))
    const route = scheduleRequests(request, original)
    const restores = methods.map(method => replaceMethod(schedule, method, (...args) => route(method, ...args)))
    const stop = subscribe(() => {
      const entry = scope.slots.entries('conversation.session.header.utilities').find(entry => entry.options.id === 'schedule-catalog')
      const catalog = entry?.inject?.()
      if (catalog) void catalog.onRetry(catalog.hooks.catalog.getSnapshot().readRequest)
    })
    return () => { stop(); restores.forEach(restore => restore()) }
  }))
}
