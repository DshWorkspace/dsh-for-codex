import { acpAgentBrand } from '../shared/acp-presets.js'
import { antigravityDirectories } from './acp/antigravity-directory.mjs'
import { fiveHourMinutes, weeklyMinutes } from '../shared/account-quota.js'

const claudeRequest = {
  type: 'control_request', request_id: 'quota',
  request: { subtype: 'get_usage', skip_behaviors: true },
}

function resetSeconds(value) {
  const seconds = typeof value === 'string' ? Date.parse(value) / 1_000 : value
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

function remainingPercent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined
}

function fromUsedPercent(value) {
  return Number.isFinite(value) ? remainingPercent(100 - value) : undefined
}

function label(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function unavailable(message) {
  return /please sign in|not (?:signed|logged) in|authentication required|sign in to view|unauthenticated|usage limits are managed by your team|can't show your plan's usage here|unknown (?:command|subcommand|option)|unrecognized subcommand|unsupported control request subtype/i.test(message ?? '')
}

/** 仅解析账户快照。供应商的诊断、认证信息和完整回执不进入浏览器。 */
async function readCommand(subprocess, env, signal, argv, stdin = 'ignore') {
  const child = subprocess.spawn({
    argv, cwd: process.cwd(), env, signal, graceMs: 500,
    stdio: { stdin, stdout: { maxBytes: 128 * 1_024 }, stderr: { maxBytes: 4 * 1_024 } },
  })
  const { exitCode } = await child.done
  signal.throwIfAborted()
  const stdout = child.collected.stdout.readFrom(0)
  if (exitCode === 0 && !stdout.lossy) return stdout.text
  if (unavailable(child.collected.stderr.readFrom(0).text)) return null
  throw new Error('无法读取订阅额度。')
}

function grokWindows(result) {
  const billing = result?.config ?? result
  const period = billing?.currentPeriod
  // Grok Build 2 的 usage --json 已将订阅窗口移到顶层。按量付费另计。
  let used = billing?.usedPercent ?? billing?.creditUsagePercent
  if (!Number.isFinite(used) && billing?.monthlyLimit?.val > 0 && billing.used != null) {
    used = 100 * Number(billing.used.val ?? 0) / Number(billing.monthlyLimit.val)
  }
  const remaining = fromUsedPercent(used)
  if (remaining === undefined) return []
  const weekly = billing.period === 'weekly' || period?.type === 'USAGE_PERIOD_TYPE_WEEKLY'
  return [{ key: 'plan', minutes: weekly ? weeklyMinutes : null,
    remaining, resetsAt: resetSeconds(billing.resetsAt ?? period?.end ?? billing.billingPeriodEnd) }]
}

function leaderArgs(args) {
  const index = args.findIndex(arg => arg === '--leader-socket' || arg.startsWith('--leader-socket='))
  if (index === -1) return []
  return args[index] === '--leader-socket' ? args.slice(index, index + 2) : [args[index]]
}

async function readGrok(subprocess, startup, signal, requestBilling) {
  try {
    if (startup.connection !== 'agent-host') return grokWindows(await requestBilling(signal))
  } catch (error) {
    if (error.code === -32000 || unavailable(error.message)) return []
    // 旧的 Agent 可能只通过后台服务的 CLI 命令公开这一份额度。
    if (error.code !== -32601) throw error
  }
  const stdout = await readCommand(subprocess, startup.env, signal,
    [startup.command, '--no-auto-update', 'usage', '--json', ...leaderArgs(startup.connection === 'agent-host' ? [] : startup.args)])
  return stdout && !unavailable(stdout) ? grokWindows(JSON.parse(stdout)) : []
}

function antigravityWindows(result) {
  if (unavailable(result?.error?.message ?? result?.error)) return []
  const groups = result?.command?.data?.groups ?? result?.groups
  if (!Array.isArray(groups)) throw new Error('Antigravity 未返回额度组。')
  return groups.flatMap((group, groupIndex) => (group?.buckets ?? []).flatMap((bucket, index) => {
    if (!bucket || bucket.disabled) return []
    const amount = Number.isFinite(bucket.remaining_amount) ? bucket.remaining_amount : undefined
    const fraction = bucket.remaining_fraction ?? (amount !== undefined && bucket.limit > 0 ? amount / bucket.limit : undefined)
    const remaining = Number.isFinite(fraction) ? remainingPercent(fraction * 100) : undefined
    if (remaining === undefined && amount === undefined) return []
    const minutes = bucket.window === '5h' ? fiveHourMinutes : bucket.window === 'weekly' ? weeklyMinutes : null
    return [{ key: `${groupIndex}:${bucket.id ?? index}`, group: label(group.name),
      label: minutes ? undefined : label(bucket.name), minutes, remaining, amount, unit: label(bucket.unit),
      resetsAt: resetSeconds(bucket.reset_time) }]
  }))
}

function claudeWindows(limits) {
  const windows = []
  for (const [key, value] of Object.entries(limits ?? {})) {
    if (key !== 'five_hour' && !/^seven_day(?:_|$)/u.test(key)) continue
    const remaining = fromUsedPercent(value?.utilization_precise ?? value?.utilization)
    if (remaining === undefined) continue
    const group = key.startsWith('seven_day_') ? key.slice('seven_day_'.length) : undefined
    windows.push({ key, group, minutes: key === 'five_hour' ? fiveHourMinutes : weeklyMinutes,
      remaining, resetsAt: resetSeconds(value.resets_at) })
  }
  for (const [index, value] of (limits?.model_scoped ?? []).entries()) {
    const remaining = fromUsedPercent(value?.utilization_precise ?? value?.utilization)
    if (remaining === undefined) continue
    windows.push({ key: `model:${index}`, group: label(value.display_name), minutes: weeklyMinutes,
      remaining, resetsAt: resetSeconds(value.resets_at) })
  }
  return windows
}

async function readClaude(subprocess, startup, signal) {
  const executable = startup.env.CLAUDE_CODE_EXECUTABLE || process.env.CLAUDE_CODE_EXECUTABLE || 'claude'
  const stdout = await readCommand(subprocess, startup.env, signal,
    [executable, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}'],
    { data: JSON.stringify(claudeRequest) + '\n' })
  if (stdout === null) return []
  for (const line of stdout.trim().split('\n')) {
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    const { subtype, request_id: id, response, error } = frame.response ?? {}
    if (frame.type !== 'control_response' || id !== claudeRequest.request_id) continue
    if (subtype === 'success') return claudeWindows(response?.rate_limits)
    if (unavailable(error)) return []
    break
  }
  throw new Error('Claude Code 未完成额度查询。')
}

/** 仅订阅池的周期读数进入余额组件。金额上限与模型 token 不当作剩余百分比。 */
export function acpQuotaWindows(status) {
  return (status?.pools ?? []).flatMap(pool => (pool.meters ?? []).flatMap(meter => {
    const minutes = meter.window === 'PT5H' ? fiveHourMinutes : meter.window === 'P7D' ? weeklyMinutes : null
    const remaining = fromUsedPercent(meter.usedPercent)
    if (!minutes || remaining === undefined) return []
    return [{ key: pool.poolId + ':' + meter.meterId, minutes, remaining, resetsAt: resetSeconds(meter.resetsAt),
      ...(pool.poolId !== 'plan' && { group: pool.label }) }]
  }))
}

export async function readSubscriptionQuota(subprocess, startup, signal, requestGrokBilling, readAcpQuota) {
  const brand = startup.connection === 'agent-host' ? 'grok' : acpAgentBrand(startup.command)
  // 标准读取只使用已握手并声明 quota 的连接，不根据自定义命令猜测 CLI 参数。
  if (readAcpQuota && startup.connection !== 'agent-host') {
    const status = await readAcpQuota(signal).catch(error => {
      if (!brand) throw error
    })
    signal.throwIfAborted()
    const windows = acpQuotaWindows(status)
    if (windows.length) return windows
  }
  switch (brand) {
    case 'grok': return readGrok(subprocess, startup, signal, requestGrokBilling)
    case 'antigravity': {
      // usage 子命令不接受目录选项，需放在命令名前，且与受管 Hub 使用同一个登录环境。
      const paths = startup.connection === 'web-ui' && antigravityDirectories(startup.args.slice(1), startup.env, true)
      const args = paths ? ['--gemini_dir=' + paths.gemini, '--app_data_dir=' + paths.app] : []
      const stdout = await readCommand(subprocess, startup.env, signal, [startup.command, ...args, 'usage', '--json'])
      return stdout && !unavailable(stdout) ? antigravityWindows(JSON.parse(stdout)) : []
    }
    case 'claude': return readClaude(subprocess, startup, signal)
    default: return []
  }
}
