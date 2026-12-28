import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { z } from 'zod'
import { installGitGraphClient } from '../src/client/native-dsh/git-graph.js'
import { installGitGraphHost } from '../src/host/git-graph.mjs'
import { resolveWorkspaceFileScope } from '../src/host/workspace-paths.mjs'

const pkg = '@whiteplusms/dsh-git-graph'
const codec = schema => ({ mode: 'strict', typeSymbol: 'fixture#value', create: () => schema })
const methods = ['repositories', 'checkout']
const invocations = methods.map(method => ({
  id: `${pkg}#gitGraph/${method}`, namespace: 'gitGraph', service: 'gitGraph', method,
  scope: { context: 'agent', wire: 'agentId' }, invocation: { kind: 'direct' },
  parameters: [
    { name: 'agent', source: 'lookup', wire: 'agentId', lookup: 'agent', codec: codec(z.string()) },
    { name: 'request', source: 'json', wire: 'request', codec: codec(z.object({ ref: z.string() }).strict()) },
  ],
  result: codec(z.string()), cancellation: { parameter: 'signal' },
}))

test('Git Graph 通过原插件服务读写会话目录，先核对所有者，拒绝未知目录且不重放', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('loader', { import: name => import(name) })
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService)
  const calls = []
  const reads = []
  const directories = new Map([['codex:same', process.cwd()], ['acp:first:same', import.meta.dirname]])
  ctx.typert.lookups.register('workspaceFileScope', {
    parameter: 'workspaceFileScope', wire: 'workspaceFileScopeId', resource: 'session',
    hostTypeSymbol: 'fixture#scope', wireTypeSymbol: 'fixture#id',
    resolve(id) {
      reads.push(id)
      if (id === 'codex:remote') return { sessionId: id, workspaceRoot: process.cwd(),
        roots: [{ host: { kind: 'exec-host', id: 'ssh' }, rootDir: process.cwd() }] }
      if (id === 'acp:first:same') return { sessionId: id, roots: [{ host: { kind: 'local' }, rootDir: import.meta.dirname }] }
      return resolveWorkspaceFileScope(id, key => directories.get(key))
    },
  })
  ctx.provide('gitGraph', Object.fromEntries(methods.map(method => [method, (agent, request, signal) => {
    calls.push([method, agent.session.header.cwd, request.ref, signal.aborted])
    if (request.ref === 'error') throw new Error('checkout failed')
    return agent.session.header.cwd
  }])))
  const host = await ctx.inject(['gitGraph', 'typert'], installGitGraphHost)
  // 服务可以先于插件的 Typert 清单就绪。
  const register = () => ctx.typert.register({
    package: pkg, face: 'host', schemas: [], invocations, model: { services: [], events: [], objects: [] },
  })
  const unload = register()
  const invoke = (sessionId, ref, kind = 'owner', method = 'checkout') => ctx.typertGateway.invoke({
    namespace: 'codexGitGraph', method, args: { sessionId, request: { ref } },
    peer: { id: kind, ctx, principal: { kind }, signal: t.signal }, signal: t.signal,
  })
  await assert.rejects(invoke('codex:same', 'main', 'guest'), { code: 'remote-access/denied' })
  await assert.rejects(invoke('codex:same', 42))
  await assert.rejects(invoke('same', 'main'), { code: 'gitGraph/workspace-unavailable' })
  assert.deepEqual(reads, [])
  await assert.rejects(invoke('codex:missing', 'main'), { code: 'gitGraph/workspace-unavailable' })
  await assert.rejects(invoke('codex:remote', 'main'), { code: 'gitGraph/workspace-unavailable' })
  assert.deepEqual(calls, [])
  assert.equal(await invoke('codex:same', 'main', 'owner', 'repositories'), process.cwd())
  assert.equal(await invoke('acp:first:same', 'next'), import.meta.dirname)
  directories.set('codex:same', import.meta.dirname)
  await assert.rejects(invoke('codex:same', 'error'))
  assert.deepEqual(calls, [
    ['repositories', process.cwd(), 'main', false],
    ['checkout', import.meta.dirname, 'next', false],
    ['checkout', import.meta.dirname, 'error', false],
  ])
  await unload()
  await assert.rejects(invoke('codex:same', 'main'), { code: 'gateway/definition-unavailable' })
  register()
  assert.equal(await invoke('codex:same', 'main'), import.meta.dirname)
  await host.dispose()
  await assert.rejects(invoke('codex:same', 'main'), { code: 'gateway/definition-unavailable' })
  assert.ok(ctx.typert.local.get('gitGraph/checkout'))
})

test('独立页和聚合页按发起会话转发 Git Graph，保留原生调用，卸载恢复原方法', async t => {
  const saved = globalThis.__DSH_CODEX_WEB_MODE__
  t.after(() => { globalThis.__DSH_CODEX_WEB_MODE__ = saved })
  globalThis.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: 'first' }] }
  const draft = 'web-new-11111111-2222-4333-8444-555555555555'
  let worktree
  const sessions = {
    list: { getSnapshot: () => ({ byId: { ['codex:' + draft]: { cwd: '/alias', nativeCwd: '/real' } } }) },
    binding: () => ({ session: { worktreeDraft: { getSnapshot: () => worktree } } }),
  }
  for (const aggregate of [false, true]) {
    const original = Object.fromEntries(methods.map(name => [name, (...args) => ['original', ...args]]))
    const gitGraph = { ...original }
    let release
    const mounted = Promise.withResolvers()
    const scope = {
      sessions, typert: { remotes: { list: () => invocations } },
      remote: { gitGraph, $mount: ({ descriptors }) => {
        scope.remote.codexGitGraph = Object.fromEntries(descriptors.map(({ method }) => [method, (...args) => [method, ...args]]))
        return mounted.promise
      } },
      get: key => scope.remote[key.slice('remote.'.length)],
      effect: install => { release = install() },
    }
    const ready = installGitGraphClient({ inject: (_, install) => install(scope) }, aggregate)
    const pending = gitGraph.repositories(aggregate ? 'codex:same' : 'same', {}, t.signal)
    mounted.resolve(() => {})
    await ready
    assert.deepEqual(await pending, ['repositories', 'codex:same', {}, t.signal])
    if (aggregate) {
      assert.deepEqual(await gitGraph.checkout('same', {}), ['original', 'same', {}])
      assert.deepEqual(await gitGraph.checkout('first:same:id', {}), ['checkout', 'acp:first:same:id', {}])
      assert.deepEqual(await gitGraph.repositories('codex:' + draft, {}), ['repositories', `codex:${draft}:/real`, {}])
      worktree = { kind: 'existing', path: '/checkout' }
      assert.deepEqual(await gitGraph.checkout('codex:' + draft, {}), ['checkout', `codex:${draft}:/checkout`, {}])
      worktree = { kind: 'new', baseRef: 'refs/heads/main' }
      const [, id] = await gitGraph.checkout('codex:' + draft, {})
      assert.equal(await resolveWorkspaceFileScope(id.slice('codex:'.length), assert.fail), undefined)
    }
    await release()
    assert.deepEqual(gitGraph, original)
  }
})
