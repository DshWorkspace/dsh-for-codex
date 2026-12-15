import { codexSchedulePath } from '../shared/schedule-for-codex.js'
import pkg from '../../package.json' with { type: 'json' }
import { installDualWebEntry, installStandaloneAcpEntry } from './dual-web-entry.mjs'
import { createWebModeRoute, openWebModes } from './web-mode.mjs'
import { acpModeAgentId, webModeFor } from '../shared/web-mode.js'
import { installCodexHost } from './codex-adapter.mjs'
import { acpAgentMetadata } from './acp-configuration.mjs'
import { openAcpSettings } from './acp-settings.mjs'
import { createAcpRuntime } from './acp/routes.mjs'
import { installHostSubscriptions } from './web-subscriptions.mjs'
import { createAggregateWorkspacePathsRoute } from './workspace-paths.mjs'
import { createWorkspaceMembershipRoute } from './workspace-membership.mjs'
import { subscriptionPaths } from '../shared/web-subscriptions.js'

export const name = pkg.name
export const inject = ['connection', 'loader', 'attachments']

export async function apply(ctx, { sharedWeb = false, acpAgents = [] } = {}) {
  const owner = new AbortController()
  const profile = ctx.get('profileContext')
  ctx.effect(() => () => owner.abort())
  const state = sharedWeb && await openWebModes(profile)
  const settings = profile && await openAcpSettings(profile, acpAgents, message => ctx.logger.warn(message)).catch(error => {
    ctx.logger.warn('无法载入 ACP Agent 设置。', error.message)
    return undefined
  })
  let acpRuntime
  const subscriptions = new Map()
  ctx.inject(['typert'], scope => installHostSubscriptions(scope, subscriptions))
  function registerRoute(route, scope) {
    if (route.methods.includes('GET') && Object.values(subscriptionPaths).includes(route.path)) {
      scope.effect(() => {
        subscriptions.set(route.path, route.fetch)
        return () => {
          if (subscriptions.get(route.path) === route.fetch) subscriptions.delete(route.path)
        }
      })
    }
    return scope.effect(() => scope.connection.fetch.register(route))
  }
  registerRoute(createAggregateWorkspacePathsRoute(), ctx)
  if (state) ctx.inject(['workspaceRegistry', 'sessions', 'sessionPersistence'], scope =>
    registerRoute(createWorkspaceMembershipRoute(scope), scope))
  const getAcpSources = () => {
    const acpAgents = acpAgentMetadata((settings?.agents ?? []).filter(agent => agent.enabled !== false))
    const drainingAcpAgents = acpRuntime?.drainingAgents()
    return { acpAgents, ...(drainingAcpAgents?.length && { drainingAcpAgents }) }
  }
  ctx.effect(() => ctx.connection.fetch.register(createWebModeRoute(state, getAcpSources)))
  if (state) installDualWebEntry(ctx, state, getAcpSources)
  else installStandaloneAcpEntry(ctx, getAcpSources)
  const unifiedMode = () => webModeFor({ ...state.preferences, ...getAcpSources() })
  const acpAvailable = () => {
    if (!state) return true
    if (state.preferences.exclusive) return false
    if (state.preferences.coexist) return true
    const mode = unifiedMode()
    return mode === 'aggregate' || acpModeAgentId(mode) !== undefined
  }
  if (settings) {
    const [reference, { formatAcpMarkdown }, { formatSessionMarkdown }] = await Promise.all([
      ctx.loader.import('@deepseek-ai/dsh-session-reference'),
      import('../../dist/session-markdown.mjs'),
      ctx.loader.import('@deepseek-ai/dsh-session-log-export'),
    ])
    const referenceTools = { ...reference,
      render: (snapshot, agentId, context) => formatAcpMarkdown(snapshot, agentId, formatSessionMarkdown, context) }
    ctx.effect(() => ctx.connection.fetch.register(settings.route))
    ctx.inject(['subprocess'], scope => {
      const lifetime = new AbortController()
      const signal = AbortSignal.any([owner.signal, lifetime.signal])
      const runtime = createAcpRuntime(settings.agents, signal, scope.subprocess, settings.subscribe, ctx.attachments, referenceTools)
      acpRuntime = runtime
      scope.effect(() => () => {
        lifetime.abort()
        if (acpRuntime === runtime) acpRuntime = undefined
      })
      for (const route of runtime.routes) registerRoute({
        ...route, fetch: request => acpAvailable() ? route.fetch(request) : new Response(null, { status: 404 }),
      }, scope)
    })
  }
  const codexAvailable = () => !state || state.preferences.coexist || ['codex', 'aggregate'].includes(unifiedMode())
  const register = (route, scope = ctx) => {
    const available = route.path === codexSchedulePath ? () => codexAvailable() || acpAvailable()
      : route.path.startsWith('/api/acp/') ? acpAvailable : codexAvailable
    return registerRoute(state ? {
      ...route, fetch: request => available() ? route.fetch(request) : new Response(null, { status: 404 }),
    } : route, scope)
  }
  return installCodexHost(ctx, owner.signal, profile, !state, register, codexAvailable, acpAvailable, () => acpRuntime)
}
