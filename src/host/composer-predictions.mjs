import { readFile, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { connect as tlsConnect } from 'node:tls'
import {
  buildPredictionPrompt, defaultPredictionSettings, isPredictionSettingValue,
  normalizePredictionEntry, parsePredictionText, predictionCacheEndpoint, predictionsEndpoint, predictionSettingsEndpoint,
} from '../shared/composer-predictions.js'
import { subagentParentThreadId } from '../shared/codex-subagents.js'
import { planModeOf } from '../shared/plan-mode.js'
import { CodexRpcError, openCodexReader } from './app-server.mjs'
import { createCodexCapabilityRoute, invalidCapabilityRequest } from './codex-capability-route.mjs'
import { createDefaultPreference } from './default-preference.mjs'
import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'
import { readLatestTurn } from './live-history.mjs'
import { openRollout } from './rollout-file.mjs'
import { readConversationQueue } from './thread-runtime.mjs'

const configUrl = 'https://chatgpt.com/backend-api/wham/predictions/config'
const configSuccessTtlMs = 15 * 60_000
const configFailureTtlMs = 2 * 60_000
const configTimeoutMs = 10_000
const sampleTimeoutMs = 30_000
const defaultMaxConcurrency = 4
const defaultWatcherReconnectDelayMs = 3_000
const compactionLinePattern = /"(?:compacted|context_compacted)"/
const settingFields = Object.keys(defaultPredictionSettings)

function hasAssistantReply(turn) {
  return Boolean(turn?.items?.some(item =>
    item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string' && item.text.trim()))
}

function isSubagentThread(thread) {
  if (!thread) return false
  if (subagentParentThreadId(thread)) return true
  if (typeof thread.source === 'string') return thread.source.startsWith('subAgent')
  return Boolean(thread.source && typeof thread.source === 'object' && 'subAgent' in thread.source)
}

function proxyBypassed(hostname, noProxy) {
  if (!noProxy) return false
  const host = hostname.toLowerCase()
  for (const raw of noProxy.split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const bare = entry.replace(/^https?:\/\//, '').split(':')[0]
    if (bare.startsWith('.')) {
      if (host.endsWith(bare) || host === bare.slice(1)) return true
    } else if (host === bare || host.endsWith(`.${bare}`)) {
      return true
    }
  }
  return false
}

function resolveHttpsProxy(targetUrl) {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy
  if (!raw) return null
  const target = new URL(targetUrl)
  if (proxyBypassed(target.hostname, process.env.NO_PROXY || process.env.no_proxy)) return null
  try {
    const proxy = new URL(raw)
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return null
    return proxy
  } catch {
    return null
  }
}

/** 支持本地 HTTP CONNECT 代理的只读 HTTPS JSON GET，不跟随重定向避免泄露 Bearer 凭据。 */
async function defaultFetchHttpsJson(targetUrl, headers, signal) {
  const proxy = resolveHttpsProxy(targetUrl)
  if (!proxy) {
    const response = await fetch(targetUrl, { method: 'GET', headers, redirect: 'manual', signal })
    if (response.status !== 200) return null
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) return null
    return response.json()
  }

  const target = new URL(targetUrl)
  const targetPort = Number(target.port) || 443
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80)
  const proxyHeaders = { Host: `${target.hostname}:${targetPort}` }
  if (proxy.username || proxy.password) {
    const credentials = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')
    proxyHeaders['Proxy-Authorization'] = `Basic ${credentials}`
  }

  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    let settled = false
    let tunnel
    let tlsSocket
    let request
    const finish = (error, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      request?.destroy()
      tlsSocket?.destroy()
      tunnel?.destroy()
      finish(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const connectReq = httpRequest({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
    })
    connectReq.on('error', error => finish(error))
    connectReq.on('connect', (res, socket) => {
      tunnel = socket
      if (res.statusCode !== 200) {
        socket.destroy()
        finish(null, null)
        return
      }
      if (signal.aborted) {
        socket.destroy()
        finish(signal.reason)
        return
      }
      tlsSocket = tlsConnect({ socket, servername: target.hostname })
      tlsSocket.on('error', error => finish(error))
      request = httpsRequest({
        hostname: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        createConnection: () => tlsSocket,
      }, response => {
        if (response.statusCode !== 200 || !(response.headers['content-type'] ?? '').includes('application/json')) {
          response.resume()
          finish(null, null)
          return
        }
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('error', error => finish(error))
        response.on('end', () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            finish(null, null)
          }
        })
      })
      request.on('error', error => finish(error))
      request.end()
    })
    connectReq.end()
  })
}

async function defaultReadChatgptAuth(codexHome) {
  if (!codexHome) return null
  const path = join(codexHome, 'auth.json')
  try {
    const [info, raw] = await Promise.all([stat(path), readFile(path, 'utf8')])
    const auth = JSON.parse(raw)
    if ((auth.auth_mode ?? 'chatgpt') !== 'chatgpt') return null
    const accessToken = auth.tokens?.access_token
    if (typeof accessToken !== 'string' || !accessToken.trim()) return null
    const accountId = typeof auth.tokens?.account_id === 'string' && auth.tokens.account_id.trim()
      ? auth.tokens.account_id.trim() : undefined
    return { cacheKey: `${path}:${info.mtimeMs}:${accountId ?? ''}`, accessToken, accountId }
  } catch {
    return null
  }
}

/** 通过内存轮次和 rollout 流式扫描确认线程是否发生过上下文压缩，命中即停。 */
export async function hasThreadCompaction(thread, signal) {
  if (Array.isArray(thread?.turns)) {
    for (const turn of thread.turns) {
      if (turn?.items?.some(item => item?.type === 'contextCompaction')) return true
    }
  }
  if (typeof thread?.path !== 'string' || !thread.path) return false
  let handle
  try {
    handle = await openRollout(thread.path, signal)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  const stream = handle.read(0)
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (signal.aborted) break
      if (!compactionLinePattern.test(line)) continue
      try {
        const record = JSON.parse(line)
        if (record?.type === 'compacted'
          || (record?.type === 'event_msg' && record?.payload?.type === 'context_compacted')) {
          return true
        }
      } catch { /* 忽略残行。 */ }
    }
    return false
  } catch (error) {
    if (signal.aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR') return false
    throw error
  } finally {
    lines.close()
    stream.destroy()
    await handle.file.close().catch(() => {})
  }
}

/**
 * 为 Codex 主会话提供 Profile 级预测开关与实时 thread/sample 预测路由。
 * 仅在 ChatGPT 订阅登录态且会话满足实时未压缩条件时工作，不伪装 Desktop 客户端身份。
 */
export function createComposerPredictions(socketPath, ownerSignal, cacheDirectory, options = {}) {
  const readAuth = options.readAuth ?? defaultReadChatgptAuth
  const fetchJson = options.fetchJson ?? defaultFetchHttpsJson
  const random = options.random ?? Math.random
  const now = options.now ?? Date.now
  const checkCompaction = options.hasThreadCompaction ?? hasThreadCompaction
  const maxConcurrency = options.maxConcurrency ?? defaultMaxConcurrency
  const watcherReconnectDelayMs = options.watcherReconnectDelayMs ?? defaultWatcherReconnectDelayMs
  const stored = createDefaultPreference(
    cacheDirectory && join(cacheDirectory, 'web-prediction-settings.json'),
    'preferences',
  )
  const savedPredictions = createDefaultPreference(
    cacheDirectory && join(cacheDirectory, 'web-predictions.json'),
    'predictions',
  )

  const trackedThreads = new Set()
  const lastStatuses = new Map()
  const sampledTurns = new Map()
  const activeJobs = new Map()
  const queuedThreads = []
  const queuedSet = new Set()
  const observers = new Set()
  let watcherStarted = false
  let watcherConnection = null
  let reconnectTimer = null

  ownerSignal?.addEventListener('abort', () => {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    cancelAllJobs()
    watcherConnection?.close()
    watcherConnection = null
  }, { once: true })

  function notifyObservers(threadId, prediction) {
    for (const observer of observers) {
      if (observer.threadId !== threadId || observer.signal.aborted) continue
      observer.send({ type: 'prediction', prediction })
    }
  }

  function predictionMap(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  async function readSavedPrediction(threadId) {
    const map = predictionMap(await savedPredictions.get())
    return Object.hasOwn(map, threadId) ? normalizePredictionEntry(map[threadId]) : null
  }

  async function savePrediction(threadId, entry) {
    const normalized = normalizePredictionEntry(entry)
    if (!normalized) return null
    await savedPredictions.update(previous => ({ ...predictionMap(previous), [threadId]: normalized }))
    sampledTurns.set(threadId, normalized.turnId)
    notifyObservers(threadId, normalized)
    return normalized
  }

  async function clearSavedPrediction(threadId, turnId) {
    let removed = false
    await savedPredictions.update(previous => {
      const map = predictionMap(previous)
      if (!Object.hasOwn(map, threadId)) return map
      if (turnId && map[threadId]?.turnId !== turnId) return map
      removed = true
      const next = { ...map }
      delete next[threadId]
      return next
    })
    if (removed) notifyObservers(threadId, null)
  }

  function removeFromQueue(threadId) {
    if (!queuedSet.delete(threadId)) return
    const index = queuedThreads.indexOf(threadId)
    if (index >= 0) queuedThreads.splice(index, 1)
  }

  function cancelJob(threadId, clearCache = false) {
    removeFromQueue(threadId)
    const active = activeJobs.get(threadId)
    if (active) {
      activeJobs.delete(threadId)
      active.controller.abort()
    }
    if (clearCache) void clearSavedPrediction(threadId).catch(() => {})
  }

  function cancelAllJobs() {
    queuedThreads.length = 0
    queuedSet.clear()
    for (const active of activeJobs.values()) active.controller.abort()
    activeJobs.clear()
  }

  function drainQueue() {
    while (activeJobs.size < maxConcurrency && queuedThreads.length > 0 && !ownerSignal?.aborted) {
      const threadId = queuedThreads.shift()
      queuedSet.delete(threadId)
      if (!trackedThreads.has(threadId) || activeJobs.has(threadId)) continue
      const controller = new AbortController()
      const jobSignal = ownerSignal ? AbortSignal.any([controller.signal, ownerSignal]) : controller.signal
      const job = { controller }
      activeJobs.set(threadId, job)
      void samplePrediction(threadId, undefined, jobSignal, { background: true })
        .catch(() => {})
        .finally(() => {
          if (activeJobs.get(threadId) === job) activeJobs.delete(threadId)
          drainQueue()
        })
    }
  }

  function enqueueBackgroundSample(threadId) {
    if (ownerSignal?.aborted || !trackedThreads.has(threadId)) return
    if (activeJobs.has(threadId) || queuedSet.has(threadId)) return
    queuedSet.add(threadId)
    queuedThreads.push(threadId)
    drainQueue()
  }

  function handleNotification(message) {
    const { method, params } = message
    const threadId = params?.threadId
    if (!threadId || !trackedThreads.has(threadId)) return
    if (method === 'thread/status/changed') {
      const next = params.status?.type
      const previous = lastStatuses.get(threadId)
      if (next) lastStatuses.set(threadId, next)
      if (next === 'active') {
        cancelJob(threadId, true)
      } else if (previous === 'active' && next === 'idle') {
        enqueueBackgroundSample(threadId)
      }
      return
    }
    if (method === 'thread/archived' || method === 'thread/deleted') {
      cancelJob(threadId, true)
    }
  }

  function ensureWatcher() {
    if (watcherStarted || ownerSignal?.aborted) return
    watcherStarted = true
    const run = async () => {
      while (!ownerSignal?.aborted) {
        let connection
        try {
          connection = await openCodexReader(socketPath, ownerSignal ?? new AbortController().signal, handleNotification)
          watcherConnection = connection
          await connection.closed
        } catch {
          // App Server 暂不可用或重启时按固定间隔重连，不影响主请求路径。
        } finally {
          if (watcherConnection === connection) watcherConnection = null
          connection?.close()
        }
        if (ownerSignal?.aborted) break
        await new Promise(resolve => {
          const timer = setTimeout(() => { reconnectTimer = null; resolve() }, watcherReconnectDelayMs)
          reconnectTimer = timer
        })
      }
    }
    void run()
  }

  /** 登记在 DSH 中打开过或发送过消息的会话，仅对这些会话响应 active -> idle 自动采样。 */
  function trackThread(threadId, initialStatus) {
    if (typeof threadId !== 'string' || !threadId.trim() || ownerSignal?.aborted) return
    const id = threadId.trim()
    trackedThreads.add(id)
    if (initialStatus === 'active') {
      lastStatuses.set(id, 'active')
      cancelJob(id, true)
    } else if (initialStatus && !lastStatuses.has(id)) {
      lastStatuses.set(id, initialStatus)
    }
    ensureWatcher()
  }

  /** 订阅单条会话的预测更新：登记跟踪、立即推送当前缓存并接收后续实时变更。 */
  function watch(threadId, send, signal, initialStatus) {
    if (signal.aborted || typeof threadId !== 'string' || !threadId.trim()) return
    const id = threadId.trim()
    trackThread(id, initialStatus)
    const observer = { threadId: id, send, signal }
    observers.add(observer)
    signal.addEventListener('abort', () => observers.delete(observer), { once: true })
    void readSavedPrediction(id).then(prediction => {
      if (!signal.aborted) send({ type: 'prediction', prediction })
    }).catch(() => {})
  }

  let cachedConfig
  let inFlightConfig

  function normalize(saved) {
    return Object.fromEntries(settingFields.map(key => [
      key, isPredictionSettingValue(key, saved?.[key]) ? saved[key] : defaultPredictionSettings[key],
    ]))
  }

  async function getSettings() {
    return normalize(await stored.get())
  }

  const settingsRoute = createCodexCapabilityRoute(predictionSettingsEndpoint, undefined, getSettings, async (body, signal) => {
    const changed = settingFields.filter(key => Object.hasOwn(body, key))
    if (!changed.length || !changed.every(key => isPredictionSettingValue(key, body[key]))) {
      throw invalidCapabilityRequest('输入预测设置无效。')
    }
    const patch = Object.fromEntries(changed.map(key => [key, body[key]]))
    const updated = await stored.update(previous => {
      signal.throwIfAborted()
      return { ...normalize(previous), ...patch }
    })
    if (patch.enabled === false) cancelAllJobs()
    return updated
  })

  const cacheRoute = createCodexCapabilityRoute(predictionCacheEndpoint, undefined, async query => {
    const threadId = typeof query.threadId === 'string' ? query.threadId.trim() : ''
    if (!threadId) throw invalidCapabilityRequest('缺少线程标识。')
    return { prediction: await readSavedPrediction(threadId) }
  }, async (body, signal) => {
    const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : ''
    const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : ''
    if (!threadId) throw invalidCapabilityRequest('缺少线程标识。')
    signal.throwIfAborted()
    await clearSavedPrediction(threadId, turnId || undefined)
    return { cleared: true }
  })

  async function readConfig(codexHome, signal) {
    const auth = await readAuth(codexHome)
    if (!auth) return null
    const timestamp = now()
    if (cachedConfig && cachedConfig.key === auth.cacheKey && cachedConfig.expiresAt > timestamp) {
      return cachedConfig.value
    }
    if (inFlightConfig && inFlightConfig.key === auth.cacheKey) {
      return inFlightConfig.promise
    }
    const fetchSignal = AbortSignal.any([
      ...(ownerSignal ? [ownerSignal] : []),
      AbortSignal.timeout(configTimeoutMs),
    ])
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex-cli',
      ...(auth.accountId && { 'ChatGPT-Account-Id': auth.accountId }),
    }
    const promise = (async () => {
      try {
        const value = await fetchJson(configUrl, headers, fetchSignal)
        const valid = value && typeof value === 'object' ? value : null
        cachedConfig = {
          key: auth.cacheKey,
          value: valid,
          expiresAt: now() + (valid ? configSuccessTtlMs : configFailureTtlMs),
        }
        return valid
      } catch {
        cachedConfig = { key: auth.cacheKey, value: null, expiresAt: now() + configFailureTtlMs }
        return null
      } finally {
        if (inFlightConfig?.key === auth.cacheKey) inFlightConfig = undefined
      }
    })()
    inFlightConfig = { key: auth.cacheKey, promise }
    signal.throwIfAborted()
    return promise
  }

  async function samplePrediction(threadId, expectedTurnId, signal, { background = false } = {}) {
    if (signal.aborted) return { suggestion: null }
    const settings = await getSettings()
    if (signal.aborted || !settings.enabled) return { suggestion: null }

    // 单独维护底层连接取消，以便在调用方中止时先把 thread/sample/cancel 送达 App Server。
    const connectionAbort = new AbortController()
    const connection = await openCodexReader(socketPath, AbortSignal.any([
      connectionAbort.signal,
      ...(ownerSignal ? [ownerSignal] : []),
    ]))
    let sampleRequestId
    let cancelPromise
    const onAbort = () => {
      if (sampleRequestId !== undefined) {
        const requestId = sampleRequestId
        sampleRequestId = undefined
        cancelPromise = connection.request('thread/sample/cancel', { requestId }, { timeoutMs: 2_000 })
          .catch(() => {})
          .finally(() => connectionAbort.abort(signal.reason))
      } else {
        connectionAbort.abort(signal.reason)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const codexHome = options.codexHome ?? connection.initialize?.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
      const config = await readConfig(codexHome, signal)
      if (signal.aborted || !config?.is_enabled) return { suggestion: null }
      const prompt = buildPredictionPrompt(config)
      if (!prompt) return { suggestion: null }
      if (typeof config.live_sample_rate === 'number' && config.live_sample_rate < 1 && random() >= config.live_sample_rate) {
        return { suggestion: null }
      }

      // 仅检查已加载且空闲的持久主会话，绝不冷恢复历史或已卸载线程。
      const read = await connection.request('thread/read', { threadId, includeTurns: false })
      signal.throwIfAborted()
      const thread = read?.thread
      if (!thread || thread.status?.type !== 'idle' || thread.ephemeral || thread.archived || isSubagentThread(thread)) {
        return { suggestion: null }
      }
      if (planModeOf(thread) === 'plan') return { suggestion: null }
      if (thread.modelProvider && thread.modelProvider !== 'openai') return { suggestion: null }
      if (thread.model && Array.isArray(config.unsupported_models) && config.unsupported_models.includes(thread.model)) {
        return { suggestion: null }
      }

      const queued = await readConversationQueue(connection.request, threadId).catch(() => [])
      signal.throwIfAborted()
      if (queued.length > 0) return { suggestion: null }

      if (await checkCompaction(thread, signal)) return { suggestion: null }
      signal.throwIfAborted()

      let targetTurnId = expectedTurnId
      if (!targetTurnId && background) {
        const latestTurn = await readLatestTurn(connection.request, threadId, 'full')
        signal.throwIfAborted()
        if (!latestTurn || latestTurn.status !== 'completed' || !hasAssistantReply(latestTurn)) {
          return { suggestion: null }
        }
        targetTurnId = latestTurn.id
        if (!targetTurnId || sampledTurns.get(threadId) === targetTurnId) return { suggestion: null }
        const existing = await readSavedPrediction(threadId)
        signal.throwIfAborted()
        if (existing?.turnId === targetTurnId) return { suggestion: existing.text, sourceTurnId: targetTurnId }
      }
      if (!targetTurnId) return { suggestion: null }
      sampledTurns.set(threadId, targetTurnId)

      const modelOverride = typeof config.prediction_model === 'string' && config.prediction_model.trim()
        ? config.prediction_model.trim() : undefined
      const params = {
        threadId,
        expectedTurnId: targetTurnId,
        prompt,
        effort: config.prediction_reasoning_effort || null,
        threadSource: 'composer_predictions',
        turnTrigger: 'composer_predictions',
        responsesapiClientMetadata: {
          prediction_source_thread_id: threadId,
          prediction_source_turn_id: targetTurnId,
          prediction_trigger: 'live',
        },
        disableMcp: true,
        ...(modelOverride && { model: modelOverride }),
      }
      const response = await connection.request('thread/sample', params, {
        timeoutMs: sampleTimeoutMs,
        onRequestId: id => { sampleRequestId = id },
      })
      sampleRequestId = undefined
      if (signal.aborted) return { suggestion: null }
      const suggestion = parsePredictionText(response?.text)
      const sourceTurnId = response?.sourceTurnId ?? targetTurnId
      if (suggestion) {
        await savePrediction(threadId, { turnId: sourceTurnId, text: suggestion, updatedAt: now() })
      }
      return { suggestion, ...(suggestion && { sourceTurnId }) }
    } catch (error) {
      if (signal.aborted || error instanceof CodexRpcError) return { suggestion: null }
      return { suggestion: null }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (cancelPromise) await cancelPromise
      connection.close()
    }
  }

  const route = {
    path: `/api/codex/${predictionsEndpoint}`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!isJsonRequest(request)) return json({ error: '请使用 JSON 格式提交预测请求。' }, 415)
      const body = await readJsonBody(request)
      const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : ''
      const expectedTurnId = typeof body?.expectedTurnId === 'string' ? body.expectedTurnId.trim() : ''
      if (!threadId || !expectedTurnId) return json({ error: '缺少线程或轮次标识。' }, 400)
      const signal = requestSignal(request, ownerSignal)
      const result = await samplePrediction(threadId, expectedTurnId, signal)
      return json(result)
    },
  }

  return { settingsRoute, cacheRoute, route, getSettings, trackThread, watch }
}
