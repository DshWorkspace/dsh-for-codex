import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { installHostSubscriptions } from '../src/host/web-subscriptions.mjs'
import { openSubscription, watchSubscription } from '../src/client/web-subscriptions.js'
import { subscriptionPaths } from '../src/shared/web-subscriptions.js'

test('共享订阅在无字节时关闭失效连接，重试和取消都只释放自己的逻辑流', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const requests = []
  const open = async (_kind, _query, signal) => {
    requests.push(signal)
    return new Response(new ReadableStream({ start(body) {
      signal.addEventListener('abort', () => body.error(signal.reason), { once: true })
    } }), { headers: { 'content-type': 'text/event-stream' } })
  }
  watchSubscription(open, 'acp', '', controller.signal, () => assert.fail('意外的帧'))
  await nextTurn()
  t.mock.timers.tick(45000)
  await nextTurn()
  assert.equal(requests[0].aborted, true)
  t.mock.timers.tick(3000)
  await nextTurn()
  assert.equal(requests.length, 2)
  controller.abort()
  assert.equal(requests[1].aborted, true)
})

test('Gateway 订阅按浏览器读取递送分块，取消后释放数据源', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  ctx.provide('loader', { import: specifier => import(specifier) })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService)
  const routes = new Map()
  await installHostSubscriptions(ctx, routes)
  let pulls = 0
  const stopped = Promise.withResolvers()
  const admit = Promise.withResolvers()
  const payload = new Uint8Array(140_000).map((_, index) => index % 251)
  routes.set(subscriptionPaths.codex, async request => {
    await admit.promise
    assert.equal(new URL(request.url).searchParams.get('itemCursor'), 'applied')
    return new Response(new ReadableStream({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(payload)
        else controller.enqueue(Uint8Array.of(123))
      },
      cancel: () => stopped.resolve(),
    }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const owner = { id: 'owner', ctx, principal: { kind: 'owner' }, signal: t.signal }
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(3000)])
  const request = { namespace: 'dshWebSubscriptions', method: 'open',
    args: { kind: 'codex', query: 'itemCursor=applied' }, signal }
  const guest = { ...owner, id: 'guest', principal: { kind: 'guest' } }
  await assert.rejects(async () => {
    for await (const item of await ctx.typertGateway.stream({ ...request, peer: guest })) void item
  }, { code: 'remote-access/denied' })

  function connect(kind, query, lifetime) {
    const credit = new TransformStream()
    const uplink = credit.writable.getWriter()
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield* await ctx.typertGateway.stream({ ...request, args: { kind, query }, peer: owner, signal: lifetime,
          uplink: credit.readable })
      },
      send(value) { void uplink.write(value).catch(() => {}) },
      dispose() { void uplink.close().catch(() => {}) },
    }
    return stream
  }

  let opened = false
  const opening = openSubscription(connect, 'codex', 'itemCursor=applied', signal).then(response => {
    opened = true
    return response
  })
  await nextTurn()
  assert.equal(opened, false)
  admit.resolve()
  const response = await opening
  const reader = response.body.getReader()
  assert.equal(pulls, 0)
  // 支持原生字节解码时，大帧不应再经过中间二进制字符串。
  const legacy = t.mock.method(globalThis, 'atob')
  const part = (await reader.read()).value
  assert.equal(part.length, 64 * 1024)
  assert.deepEqual(part, payload.subarray(0, part.length))
  if (Uint8Array.fromBase64) assert.equal(legacy.mock.callCount(), 0)
  await nextTurn()
  assert.equal(pulls, 1)
  const second = (await reader.read()).value
  assert.deepEqual(second, payload.subarray(part.length, part.length + second.length))
  const third = (await reader.read()).value
  assert.deepEqual(third, payload.subarray(part.length + second.length))
  assert.equal(pulls, 1)
  assert.deepEqual((await reader.read()).value, Uint8Array.of(123))
  await reader.cancel()
  await stopped.promise
  assert.equal(pulls, 2)
})
