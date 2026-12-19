import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativeRpc } from './support/codex-rpc.mjs'
import { createAuxiliaryStructuredRoute } from '../src/host/codex-ephemeral.mjs'

function post(route, body) {
  return route.fetch(new Request('http://local/api/codex/auxiliary-structured', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
}

test('临时结构化推理等待超时返回 504，中断轮次并退订', { timeout: 10000 }, async t => {
  const native = await nativeRpc(t, method => {
    if (method === 'model/list') return { data: [{ model: 'test', supportedReasoningEfforts: [] }] }
    if (method === 'config/read') return { config: {} }
    if (method === 'thread/start') return {
      thread: { id: 'temp', ephemeral: true }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never',
    }
    if (method === 'turn/start') return { turn: { id: 'unfinished' } }
    return {}
  })
  const response = await post(createAuxiliaryStructuredRoute(native.socketPath, native.signal), {
    cwd: process.cwd(), provider: 'openai', model: 'test', prompt: 'wait', outputSchema: { type: 'object' }, timeoutMs: 5000,
  })
  assert.equal(response.status, 504)
  assert.match((await response.json()).error, /超时/)
  assert.deepEqual(native.calls.slice(-2), [
    { method: 'turn/interrupt', params: { threadId: 'temp', turnId: 'unfinished' } },
    { method: 'thread/unsubscribe', params: { threadId: 'temp' } },
  ])
})

test('auxiliary-structured 强制临时只读无工具会话、校验模型档位并解析 JSON', { timeout: 5_000 }, async t => {
  const schema = { type: 'object', properties: { phase: { type: 'string' } }, required: ['phase'], additionalProperties: false }
  const native = await nativeRpc(t, (method, params, notify) => {
    if (method === 'model/list') {
      return { data: [{
        model: 'gpt-6-luna', displayName: 'GPT-6 Luna', defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }],
      }] }
    }
    if (method === 'config/read') return { config: { mcp_servers: { demo: { command: 'x' } } } }
    if (method === 'thread/start') {
      assert.equal(params.ephemeral, true)
      assert.equal(params.permissions, ':read-only')
      assert.equal(params.approvalPolicy, 'never')
      assert.deepEqual(params.config.mcp_servers, { demo: { enabled: false } })
      assert.equal(params.config.web_search, 'disabled')
      return {
        thread: { id: 'ephemeral-1', ephemeral: true },
        sandbox: { type: 'readOnly' }, approvalPolicy: 'never',
        model: params.model, modelProvider: params.modelProvider,
      }
    }
    if (method === 'turn/start') {
      assert.equal(params.effort, 'low')
      assert.deepEqual(params.outputSchema, schema)
      queueMicrotask(() => {
        notify('item/completed', { threadId: 'ephemeral-1', item: { type: 'agentMessage', phase: 'final_answer', text: '{"phase":"delivered"}' } })
        notify('turn/completed', { threadId: 'ephemeral-1', turn: { id: 'turn-1', status: 'completed' } })
      })
      return { turn: { id: 'turn-1' } }
    }
    if (method === 'thread/unsubscribe') return {}
    throw new Error('unexpected ' + method)
  })
  const route = createAuxiliaryStructuredRoute(native.socketPath, native.signal)
  const ok = await post(route, {
    cwd: '/tmp/project', provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low',
    prompt: 'classify', outputSchema: schema,
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), {
    data: { phase: 'delivered' }, provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low',
  })
  assert.ok(native.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'ephemeral-1'))

  const badEffort = await post(route, {
    cwd: '/tmp/project', provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'xhigh',
    prompt: 'classify', outputSchema: schema,
  })
  assert.equal(badEffort.status, 400)
})

test('编排器按需取回答原文和单轮累计用量，解析失败也保留回执', async t => {
  let answer = '  {"ok": true}\n'
  const native = await nativeRpc(t, (method, params, notify) => {
    if (method === 'model/list') return { data: [{ model: 'test', supportedReasoningEfforts: [] }] }
    if (method === 'config/read') return { config: {} }
    if (method === 'thread/start') return {
      thread: { id: 'tmp', ephemeral: true }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never',
    }
    if (method === 'turn/start') {
      const ids = { threadId: 'tmp', turnId: 'turn' }
      const total = { inputTokens: 32, outputTokens: 10, reasoningOutputTokens: 2, cachedInputTokens: 8, cacheWriteInputTokens: 1 }
      notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { total, last: {} } })
      notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { total } })
      notify('item/completed', { ...ids, item: { type: 'agentMessage', phase: 'final_answer', text: answer } })
      notify('item/completed', { ...ids, item: { type: 'reasoning', text: 'hidden' } })
      notify('turn/completed', { threadId: 'tmp', turn: { id: 'turn', status: 'completed' } })
      return { turn: { id: 'turn' } }
    }
    return {}
  })
  const route = createAuxiliaryStructuredRoute(native.socketPath, native.signal)
  const call = () => post(route, { cwd: process.cwd(), provider: 'openai', model: 'test',
    prompt: 'ping', outputSchema: { type: 'object' }, capture: true })
  const good = await call()
  const usage = { uncachedInputTokens: 23, cacheReadTokens: 8, cacheWriteTokens: 1, outputTokens: 10,
    totalTokens: 42, reasoningTokens: 2 }
  assert.equal(good.status, 200)
  assert.deepEqual((await good.json()).capture, { text: answer, usage })
  answer = 'invalid'
  const bad = await call()
  assert.equal(bad.status, 502)
  assert.deepEqual((await bad.json()).capture, { text: answer, usage })
  assert.equal(native.calls.filter(call => call.method === 'turn/start').length, 2)
})
