import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildPredictionPrompt, parsePredictionText } from '../src/shared/composer-predictions.js'
import { createComposerPredictions, hasThreadCompaction } from '../src/host/composer-predictions.mjs'
import { nativeRpc } from './support/codex-rpc.mjs'

function post(route, body, signal) {
  return route.fetch(new Request(`http://local${route.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }))
}

function get(route) {
  return route.fetch(new Request(`http://local${route.path}`, { method: 'GET' }))
}

const sampleConfig = {
  is_enabled: true,
  prompt_version: '5.3',
  prompt: 'Predict the user next message.',
  prompt_with_schema: '',
  prediction_model: '',
  prediction_reasoning_effort: 'high',
  unsupported_models: ['gpt-6-sol'],
  live_sample_rate: 1,
}

test('Prompt 构造和 JSON 建议解析处理 Schema、null、空白与非法输入', () => {
  assert.equal(buildPredictionPrompt({ prompt: 'base', prompt_with_schema: 'with schema' }), 'with schema')
  const built = buildPredictionPrompt(sampleConfig)
  assert.match(built, /^Predict the user next message\./)
  assert.match(built, /"suggestion"/)
  assert.equal(buildPredictionPrompt({ prompt: '   ' }), null)

  assert.equal(parsePredictionText('{"suggestion":"  继续\\n  测试  "}'), '继续 测试')
  assert.equal(parsePredictionText('{"suggestion":null}'), null)
  assert.equal(parsePredictionText('{"suggestion":"   "}'), null)
  assert.equal(parsePredictionText('not json'), null)
})

test('prediction-settings 默认开启、支持自动保存持久化并拒绝非法值', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'pred-pref-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const service = createComposerPredictions(undefined, undefined, dir)
  const initial = await get(service.settingsRoute)
  assert.equal(initial.status, 200)
  assert.deepEqual(await initial.json(), { enabled: true })

  const disabled = await post(service.settingsRoute, { enabled: false })
  assert.equal(disabled.status, 200)
  assert.deepEqual(await disabled.json(), { enabled: false })

  // 重新构造实例验证持久化到 Profile 文件。
  const reloaded = createComposerPredictions(undefined, undefined, dir)
  assert.deepEqual(await (await get(reloaded.settingsRoute)).json(), { enabled: false })

  const bad = await post(service.settingsRoute, { enabled: 'yes' })
  assert.equal(bad.status, 400)
})

test('POST /api/codex/predictions 传递公开 composer_predictions 参数、缓存配置并遵循排除条件', { timeout: 10_000 }, async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'pred-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cleanRollout = join(dir, 'clean.jsonl')
  const compactedRollout = join(dir, 'compacted.jsonl')
  const eventCompactedRollout = join(dir, 'event-compacted.jsonl')
  await writeFile(cleanRollout, '{"type":"session_meta","payload":{"id":"t1"}}\n{"type":"turn_context","payload":{"turn_id":"turn-1"}}\n')
  await writeFile(compactedRollout, '{"type":"session_meta","payload":{"id":"t2"}}\n{"type":"compacted","payload":{"replacement_history":[]}}\n')
  await writeFile(eventCompactedRollout, '{"type":"event_msg","payload":{"type":"context_compacted"}}\n')

  assert.equal(await hasThreadCompaction({ path: cleanRollout }, new AbortController().signal), false)
  assert.equal(await hasThreadCompaction({ path: compactedRollout }, new AbortController().signal), true)
  assert.equal(await hasThreadCompaction({ path: eventCompactedRollout }, new AbortController().signal), true)

  let threadState = {
    id: 't1',
    status: { type: 'idle' },
    ephemeral: false,
    archived: false,
    source: 'cli',
    modelProvider: 'openai',
    model: 'gpt-6.3-astra',
    path: cleanRollout,
  }
  let queued = []
  let configFetches = 0
  let authValue = { cacheKey: 'k1', accessToken: 'tok', accountId: 'acct-1' }

  const native = await nativeRpc(t, (method, params) => {
    if (method === 'thread/read') return { thread: threadState }
    if (method === 'thread/queue/list') return { data: queued }
    if (method === 'thread/sample') {
      assert.equal(params.threadId, 't1')
      assert.equal(params.expectedTurnId, 'turn-1')
      assert.equal(params.threadSource, 'composer_predictions')
      assert.equal(params.turnTrigger, 'composer_predictions')
      assert.equal(params.disableMcp, true)
      assert.equal(params.effort, 'high')
      assert.equal('model' in params, false)
      assert.deepEqual(params.responsesapiClientMetadata, {
        prediction_source_thread_id: 't1',
        prediction_source_turn_id: 'turn-1',
        prediction_trigger: 'live',
      })
      return { sourceTurnId: 'turn-1', responseId: 'resp-1', text: '{"suggestion":"把测试也补上"}' }
    }
    throw new Error('unexpected rpc ' + method)
  })

  const service = createComposerPredictions(native.socketPath, native.signal, dir, {
    readAuth: async () => authValue,
    fetchJson: async (url, headers) => {
      configFetches++
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/predictions/config')
      assert.equal(headers.Authorization, 'Bearer tok')
      assert.equal(headers['ChatGPT-Account-Id'], 'acct-1')
      assert.equal(headers['User-Agent'], 'codex-cli')
      return sampleConfig
    },
  })

  // 正常路径 + 远程配置缓存复用。
  const first = await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { suggestion: '把测试也补上', sourceTurnId: 'turn-1' })
  const second = await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })
  assert.deepEqual(await second.json(), { suggestion: '把测试也补上', sourceTurnId: 'turn-1' })
  assert.equal(configFetches, 1)

  const sampleCountBefore = native.calls.filter(c => c.method === 'thread/sample').length

  // 冷会话（notLoaded）绝不触发预测或冷恢复。
  threadState = { ...threadState, status: { type: 'notLoaded' } }
  assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })
  assert.equal(native.calls.some(c => c.method === 'thread/resume'), false)

  // 已压缩会话跳过。
  threadState = { ...threadState, status: { type: 'idle' }, path: compactedRollout }
  assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })

  // Plan 模式、子智能体、不支持模型、非空队列、非 OpenAI 提供商均跳过。
  for (const override of [
    { path: cleanRollout, collaborationMode: { mode: 'plan' } },
    { path: cleanRollout, source: 'subAgentThreadSpawn' },
    { path: cleanRollout, model: 'gpt-6-sol' },
    { path: cleanRollout, modelProvider: 'anthropic' },
    { path: cleanRollout, archived: true },
  ]) {
    threadState = { ...threadState, collaborationMode: undefined, source: 'cli', model: 'gpt-6.3-astra', modelProvider: 'openai', archived: false, ...override }
    assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })
  }

  threadState = { ...threadState, path: cleanRollout, archived: false }
  queued = [{ id: 'q1' }]
  assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })
  queued = []

  // 非 ChatGPT 登录态（如 API Key）直接静默跳过。
  authValue = null
  assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })
  authValue = { cacheKey: 'k1', accessToken: 'tok', accountId: 'acct-1' }

  // 开关关闭时直接跳过。
  await post(service.settingsRoute, { enabled: false })
  assert.deepEqual(await (await post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' })).json(), { suggestion: null })

  assert.equal(native.calls.filter(c => c.method === 'thread/sample').length, sampleCountBefore)
})

test('predictions-cache 跨实例持久化保存并按 turnId 精确清除', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'pred-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const native = await nativeRpc(t, method => {
    if (method === 'thread/read') {
      return { thread: { id: 't1', status: { type: 'idle' }, source: 'cli', modelProvider: 'openai', model: 'gpt-6.3-astra' } }
    }
    if (method === 'thread/queue/list') return { data: [] }
    if (method === 'thread/sample') {
      return { text: JSON.stringify({ suggestion: '继续验证' }), sourceTurnId: 'turn-2' }
    }
    throw new Error('unexpected ' + method)
  })

  const first = createComposerPredictions(native.socketPath, native.signal, dir, {
    readAuth: async () => ({ cacheKey: 'k1', accessToken: 'tok' }),
    fetchJson: async () => sampleConfig,
    now: () => 123456,
  })
  const sampled = await (await post(first.route, { threadId: 't1', expectedTurnId: 'turn-2' })).json()
  assert.deepEqual(sampled, { suggestion: '继续验证', sourceTurnId: 'turn-2' })

  // 模拟 Host 重启后新建实例读取持久化文件。
  const reloaded = createComposerPredictions(native.socketPath, native.signal, dir)
  const readRes = await reloaded.cacheRoute.fetch(new Request('http://localhost/api/codex/predictions-cache?threadId=t1'))
  assert.equal(readRes.status, 200)
  assert.deepEqual(await readRes.json(), { prediction: { turnId: 'turn-2', text: '继续验证', updatedAt: 123456 } })

  // 传旧 turnId 不会误删更新的 turn-2。
  await post(reloaded.cacheRoute, { threadId: 't1', turnId: 'turn-1' })
  const stillThere = await reloaded.cacheRoute.fetch(new Request('http://localhost/api/codex/predictions-cache?threadId=t1'))
  assert.deepEqual(await stillThere.json(), { prediction: { turnId: 'turn-2', text: '继续验证', updatedAt: 123456 } })

  // 传匹配 turnId 时精确清除。
  await post(reloaded.cacheRoute, { threadId: 't1', turnId: 'turn-2' })
  const cleared = await reloaded.cacheRoute.fetch(new Request('http://localhost/api/codex/predictions-cache?threadId=t1'))
  assert.deepEqual(await cleared.json(), { prediction: null })

  // 缺少 threadId 返回 400。
  assert.equal((await reloaded.cacheRoute.fetch(new Request('http://localhost/api/codex/predictions-cache'))).status, 400)
})

test('Host 后台监听仅跟踪 DSH 会话，在 active->idle 跃迁时自动采样、限流并发 4 并推送 SSE', { timeout: 10_000 }, async t => {
  let currentConcurrent = 0
  let maxConcurrent = 0
  const sampled = []
  const pendingSamples = new Map()
  const canceled = []
  let emitNotify
  const native = await nativeRpc(t, async (method, params) => {
    if (method === 'thread/read') {
      return { thread: { id: params.threadId, status: { type: 'idle' }, source: 'vscode', modelProvider: 'openai', model: 'gpt-6.3-astra' } }
    }
    if (method === 'thread/queue/list') return { data: [] }
    if (method === 'thread/turns/list') {
      return { data: [{ id: `turn-${params.threadId}`, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: '好了' }] }] }
    }
    if (method === 'thread/sample') {
      const tid = params.threadId
      sampled.push(tid)
      currentConcurrent++
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent)
      const gate = Promise.withResolvers()
      pendingSamples.set(tid, gate)
      await gate.promise.catch(() => {})
      currentConcurrent--
      return { text: JSON.stringify({ suggestion: `建议-${tid}` }), sourceTurnId: `turn-${tid}` }
    }
    if (method === 'thread/sample/cancel') {
      canceled.push(params.requestId)
      return {}
    }
    throw new Error('unexpected ' + method)
  })

  const service = createComposerPredictions(native.socketPath, native.signal, native.directory, {
    readAuth: async () => ({ cacheKey: 'k1', accessToken: 'tok' }),
    fetchJson: async () => sampleConfig,
    watcherReconnectDelayMs: 50,
  })

  const frames = []
  service.watch('t1', frame => frames.push(frame), native.signal, 'active')
  for (const id of ['t2', 't3', 't4', 't5']) service.trackThread(id, 'active')

  // 等旁路监听连接完成 initialize 握手。
  await new Promise(r => setTimeout(r, 80))
  emitNotify = native.notify

  // 未跟踪的纯外部会话不触发。
  emitNotify('thread/status/changed', { threadId: 'external', status: { type: 'active' } })
  emitNotify('thread/status/changed', { threadId: 'external', status: { type: 'idle' } })

  // 5 个已跟踪会话同时 active -> idle，并发上限必须为 4。
  for (const id of ['t1', 't2', 't3', 't4', 't5']) {
    emitNotify('thread/status/changed', { threadId: id, status: { type: 'idle' } })
  }
  for (let i = 0; i < 50 && pendingSamples.size < 4; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(maxConcurrent, 4)
  assert.equal(sampled.includes('external'), false)
  assert.equal(pendingSamples.size, 4)

  // 释放 t1 后，排队的 t5 自动出队执行；t1 的结果实时推送给 watch observer。
  pendingSamples.get('t1').resolve()
  for (let i = 0; i < 50 && !pendingSamples.has('t5'); i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(pendingSamples.has('t5'), true)
  for (let i = 0; i < 50 && !frames.some(f => f.type === 'prediction' && f.prediction?.text === '建议-t1'); i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.ok(frames.some(f => f.type === 'prediction' && f.prediction?.text === '建议-t1'))

  // t2 在途时新轮次开始（active），触发 cancel。
  emitNotify('thread/status/changed', { threadId: 't2', status: { type: 'active' } })
  for (let i = 0; i < 50 && canceled.length < 1; i++) await new Promise(r => setTimeout(r, 20))
  assert.ok(canceled.length >= 1)

  // 等剩余预测写入缓存并通知订阅者，再让测试清理 Profile。
  const saved = ['t3', 't4', 't5'].map(id => new Promise(resolve => {
    service.watch(id, frame => {
      if (frame.prediction) resolve(frame.prediction.text)
    }, native.signal)
  }))
  for (const gate of pendingSamples.values()) gate.resolve()
  assert.deepEqual(await Promise.all(saved), ['建议-t3', '建议-t4', '建议-t5'])
})

test('预测请求在途被浏览器中止时向 App Server 发送 thread/sample/cancel', { timeout: 10_000 }, async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'pred-cancel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const sampleStarted = Promise.withResolvers()
  const canceled = Promise.withResolvers()
  const native = await nativeRpc(t, (method, params) => {
    if (method === 'thread/read') {
      return { thread: { id: 't1', status: { type: 'idle' }, source: 'cli', modelProvider: 'openai', model: 'gpt-6.3-astra' } }
    }
    if (method === 'thread/queue/list') return { data: [] }
    if (method === 'thread/sample') {
      sampleStarted.resolve()
      return new Promise(() => {})
    }
    if (method === 'thread/sample/cancel') {
      canceled.resolve(params)
      return {}
    }
    throw new Error('unexpected ' + method)
  })

  const service = createComposerPredictions(native.socketPath, native.signal, dir, {
    readAuth: async () => ({ cacheKey: 'k1', accessToken: 'tok' }),
    fetchJson: async () => sampleConfig,
  })

  const abort = new AbortController()
  const pending = post(service.route, { threadId: 't1', expectedTurnId: 'turn-1' }, abort.signal)
  await sampleStarted.promise
  abort.abort()
  const cancelParams = await canceled.promise
  assert.equal(typeof cancelParams.requestId, 'number')
  const response = await pending
  assert.deepEqual(await response.json(), { suggestion: null })
})
