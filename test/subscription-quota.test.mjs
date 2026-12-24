import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAcpRuntime } from '../src/host/acp/routes.mjs'
import { observeAccountRateLimits } from '../src/host/account-rate-limits.mjs'
import { readSubscriptionQuota } from '../src/host/subscription-quota-providers.mjs'

test('Codex 首读失败后仍接收广播，换账户后在途读数不能覆盖新广播', async t => {
  const windows = usedPercent => ({ rateLimits: { limitId: 'codex', primary: { usedPercent, windowDurationMins: 300 } } })
  const frames = []
  let read = Promise.withResolvers()
  const notify = observeAccountRateLimits(() => read.promise, frame => frames.push(frame), t.signal)
  read.reject(new Error('temporary failure'))
  await new Promise(resolve => setImmediate(resolve))
  notify({ method: 'account/rateLimits/updated', params: windows(70) })
  assert.equal(frames.at(-1)?.windows[0]?.remaining, 30)
  read = Promise.withResolvers()
  notify({ method: 'account/updated' })
  assert.deepEqual(frames.at(-1).windows, [])
  notify({ method: 'account/rateLimits/updated', params: windows(20) })
  read.resolve(windows(30))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(frames.at(-1).windows[0].remaining, 80)
})

const now = Date.parse('2026-12-12T00:00:00Z')
const resetTime = '2026-12-12T05:00:00Z'
const resetSeconds = Date.parse(resetTime) / 1_000
const agy = { id: 'google', name: 'Gemini account', command: '/opt/bin/agy', args: ['acp'], env: { PROFILE: 'first' } }
const claude = { id: 'anthropic', name: 'Claude account', command: 'claude-agent-acp', args: [],
  env: { CLAUDE_CODE_EXECUTABLE: '/opt/bin/claude' } }

function runtime(t, agents, run) {
  const owner = new AbortController()
  t.after(() => owner.abort())
  let setAgents
  const subprocess = {
    spawn(spec) {
      let stdout = ''
      let stderr = ''
      const done = Promise.resolve(run(spec)).then(result => {
        stdout = result.stdout ?? ''
        stderr = result.stderr ?? ''
        return { exitCode: result.exitCode ?? 0 }
      })
      const collect = read => ({ readFrom: () => ({ text: read(), lossy: false }) })
      return { done, collected: { stdout: collect(() => stdout), stderr: collect(() => stderr) } }
    },
  }
  const { routes } = createAcpRuntime(agents, owner.signal, subprocess, listener => {
    setAgents = listener
    return () => {}
  })
  const quota = routes.find(route => route.path === '/api/acp/quota')
  const read = async id => {
    const response = await quota.fetch(new Request(`http://localhost/api/acp/quota?agentId=${id}`))
    assert.equal(response.status, 200)
    return response.json()
  }
  return { read, setAgents }
}

function googleQuota(weeklyFraction = 0.31) {
  return JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{
    name: 'Gemini', buckets: [
      { id: '5h', window: '5h', remaining_fraction: 0.82, reset_time: resetTime },
      { id: 'weekly', window: 'weekly', remaining_fraction: weeklyFraction, reset_time: '2026-12-19T00:00:00Z' },
      { id: 'hidden', window: 'weekly', disabled: true, remaining_fraction: 1 },
    ],
  }, {
    name: 'Claude and GPT', buckets: [
      { id: 'unused', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'requests', name: 'Requests', remaining_amount: 8, unit: 'requests' },
    ],
  }] } } })
}

test('Grok Agent Host 和 ACP 兼容新版周额度、旧账单和缺失读数，不混入按量付费', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const grok = { id: 'grok', name: 'Grok', command: '/bin/grok', args: [], env: {} }
  const current = { status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 12.75, resetsAt: resetTime,
    payAsYouGo: { mode: 'enabled', usedCents: 99 }, partialFailure: null }
  const native = { ...grok, connection: 'agent-host' }
  const { read } = runtime(t, [native], ({ argv }) => {
    assert.deepEqual(argv, [grok.command, '--no-auto-update', 'usage', '--json'])
    return { stdout: JSON.stringify(current) }
  })
  const expected = { key: 'plan', minutes: 10080, remaining: 87.25, resetsAt: resetSeconds }
  assert.deepEqual((await read(grok.id)).windows, [expected])
  const billing = result => readSubscriptionQuota(null, grok, t.signal, async () => result)
  assert.deepEqual(await billing({ config: { creditUsagePercent: 12.75,
    currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: resetTime } } }), [expected])
  assert.deepEqual(await billing({ monthlyLimit: { val: '500' }, used: { val: '100' }, billingPeriodEnd: resetTime }),
    [{ ...expected, minutes: null, remaining: 80 }])
  assert.deepEqual(await billing({ ...current, usedPercent: 100 }), [{ ...expected, remaining: 0 }])
  assert.deepEqual(await billing({ ...current, usedPercent: 0 }), [{ ...expected, remaining: 100 }])
  assert.deepEqual(await billing({ ...current, usedPercent: null }), [])
})

test('Web UI 使用 Hub 配置的登录和会话目录，目录参数位于 usage 子命令之前', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const source = { ...agy, connection: 'web-ui', args: ['acp', '--gemini_dir=/profile', '--app_data_dir', 'custom'] }
  const { read } = runtime(t, [source], ({ argv }) => {
    assert.deepEqual(argv, [agy.command, '--gemini_dir=/profile', '--app_data_dir=custom', 'usage', '--json'])
    return { stdout: googleQuota() }
  })
  assert.equal((await read(agy.id)).windows[0].remaining, 82)
})

test('订阅额度按 Agent 读取结构化的周期、模型组和零余量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const { read } = runtime(t, [agy, claude], ({ argv, stdio, env }) => {
    if (argv[0] === agy.command) {
      assert.deepEqual(argv.slice(1), ['usage', '--json'])
      assert.equal(stdio.stdin, 'ignore')
      assert.equal(env.PROFILE, 'first')
      return { stdout: googleQuota(0) }
    }
    assert.equal(argv[0], claude.env.CLAUDE_CODE_EXECUTABLE)
    assert.deepEqual(JSON.parse(stdio.stdin.data), {
      type: 'control_request', request_id: 'quota', request: { subtype: 'get_usage', skip_behaviors: true },
    })
    return { stdout: JSON.stringify({ type: 'control_response', response: {
      subtype: 'success', request_id: 'quota', response: { rate_limits: {
        five_hour: { utilization: 20, utilization_precise: 20.5, resets_at: resetTime },
        seven_day: null,
        model_scoped: [{ display_name: 'Fable', utilization: 15, resets_at: resetTime }],
      }, privateAccount: 'never published' },
    } }) }
  })
  const [google, anthropic] = await Promise.all([read(agy.id), read(claude.id)])
  assert.deepEqual(google.windows.map(({ group, minutes, remaining, amount, resetsAt }) =>
    [group, minutes, remaining, amount, resetsAt]), [
    ['Gemini', 300, 82, undefined, resetSeconds],
    ['Gemini', 10080, 0, undefined, Date.parse('2026-12-19T00:00:00Z') / 1_000],
    ['Claude and GPT', 300, 100, undefined, null],
    ['Claude and GPT', null, undefined, 8, null],
  ])
  assert.deepEqual(anthropic.windows, [
    { key: 'five_hour', minutes: 300, remaining: 79.5, resetsAt: resetSeconds },
    { key: 'model:0', group: 'Fable', minutes: 10080, remaining: 85, resetsAt: resetSeconds },
  ])
  assert.deepEqual(Object.keys(anthropic).sort(), ['retryAt', 'updatedAt', 'windows'])
})

test('合并并发读取，短暂失败沿用有效读数且明确登出清空缓存', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const gate = Promise.withResolvers()
  let calls = 0
  const { read } = runtime(t, [agy], async () => {
    calls++
    if (calls === 1) {
      await gate.promise
      return { stdout: googleQuota() }
    }
    if (calls === 2) return { exitCode: 1, stderr: 'temporary upstream timeout with private details' }
    return { exitCode: 1, stderr: 'Please sign in to view account usage.' }
  })
  const first = read(agy.id)
  const second = read(agy.id)
  gate.resolve()
  const current = await first
  assert.deepEqual(await second, current)
  assert.equal(calls, 1)
  t.mock.timers.setTime(now + 60_000)
  const delayed = await read(agy.id)
  assert.deepEqual(delayed.windows, current.windows)
  assert.equal(delayed.updatedAt, now)
  assert.equal(delayed.staleUntil, now + 300_000)
  t.mock.timers.setTime(now + 120_000)
  assert.deepEqual((await read(agy.id)).windows, [])
})

test('配置换账号会丢弃迟到回执，周期重置后隐藏上一个窗口', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const oldResult = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { read, setAgents } = runtime(t, [agy], ({ env, signal }) => {
    if (env.PROFILE === 'first') {
      started.resolve(signal)
      return oldResult.promise
    }
    if (Date.now() >= resetSeconds * 1_000) return { exitCode: 1 }
    return { stdout: googleQuota(0.63) }
  })
  const old = read(agy.id)
  const oldSignal = await started.promise
  setAgents([{ ...agy, env: { PROFILE: 'second' } }])
  assert.equal(oldSignal.aborted, true)
  assert.deepEqual((await old).windows, [])
  const future = resetSeconds * 1_000
  t.mock.timers.setTime(future - 30_000)
  assert.equal((await read(agy.id)).windows.find(window => window.minutes === 10080).remaining, 63)
  oldResult.resolve({ stdout: googleQuota(0.25) })
  t.mock.timers.setTime(future)
  const { windows } = await read(agy.id)
  assert.equal(windows.some(window => window.key === '0:5h'), false)
  assert.equal(windows.find(window => window.minutes === 10080).remaining, 63)
})

test('额度查询超时后结束等待并取消底层进程', { timeout: 12_000 }, async t => {
  let commandSignal
  const { read } = runtime(t, [agy], ({ signal }) => {
    commandSignal = signal
    return new Promise(() => {})
  })
  const watchdog = new AbortController()
  const deadline = delay(11_000, undefined, { signal: watchdog.signal })
    .then(() => assert.fail('额度请求应当已经超时'), () => {})
  try {
    assert.deepEqual((await Promise.race([read(agy.id), deadline])).windows, [])
    assert.equal(commandSignal.reason.name, 'TimeoutError')
  } finally {
    watchdog.abort()
  }
})
