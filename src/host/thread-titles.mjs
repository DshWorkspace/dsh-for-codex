import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultTitleEffort, defaultTitleModel } from '../shared/thread-title-settings.js'
import { codexSqliteHome, CodexRpcError, openCodexReader, withCodexReader } from './app-server.mjs'
import { createCodexCapabilityRoute, invalidCapabilityRequest, requiredValue } from './codex-capability-route.mjs'
import { runEphemeralStructured } from './codex-ephemeral.mjs'
import { createDefaultPreference } from './default-preference.mjs'
import { watchNativeHistory } from './history-watch.mjs'
import { readLatestTurn } from './live-history.mjs'
import { codexModelOption, readVisibleProviderModels } from './models.mjs'
import { watchConversationQueue } from './queue-watch.mjs'
import { createThreadTitleHistory } from './thread-title-history.mjs'
import { createThreadTitleUpdates, readFirstTitleMessage, readTitleContext, readTitleEvidence } from './thread-title-updates.mjs'

const booleanSettings = ['useDshTitleService', 'follow', 'showHistory', 'restoreOnFork', 'restoreManualOnFork']
const titleLength = 36
const titleProperty = { type: 'string', minLength: 1, maxLength: titleLength }
const titleSchema = {
  type: 'object', properties: { title: titleProperty },
  required: ['title'], additionalProperties: false,
}

function supportsTitle(thread) {
  return thread.historyMode === 'paginated' && !thread.ephemeral && !thread.archived
    && thread.canAcceptDirectInput !== false
}

function mayName(thread) {
  return supportsTitle(thread) && !thread.name
}

/** 由原生队列和历史唤醒，首条消息落盘前不启动推理，也无需订阅主会话。 */
async function waitForFirstMessage(socketPath, thread, job, ownerSignal) {
  const controller = new AbortController()
  const signal = ownerSignal ? AbortSignal.any([controller.signal, ownerSignal]) : controller.signal
  let changed = Promise.withResolvers()
  let queued
  let wakeQueue
  let watchingHistory = false
  job.wake = () => changed.resolve()
  const connection = await openCodexReader(socketPath, signal, ({ method, params, id }) => {
    if (id !== undefined || params?.threadId !== thread.id) return
    if (method === 'thread/status/changed' || method === 'thread/queue/changed') wakeQueue?.()
    job.wake?.()
  })
  const request = connection.request
  void connection.closed.then(() => changed.resolve())
  try {
    const configResult = await request('config/read', { cwd: thread.cwd, includeLayers: false }).catch(() => null)
    const sqliteHome = codexSqliteHome(configResult, connection.initialize.codexHome)
    wakeQueue = watchConversationQueue(request, thread.id, sqliteHome, ({ submissions }) => {
      queued = submissions
      job.wake()
    }, signal)

    let missingSince
    while (!signal.aborted) {
      changed = Promise.withResolvers()
      let current, first
      try {
        current = (await request('thread/read', { threadId: thread.id })).thread
        if (!mayName(current)) return
        first = await readFirstTitleMessage(request, thread.id)
      } catch (error) {
        // 首次写入中，rollout 和分页历史索引可能先后就绪。此时继续等原生首条消息。
        if (!(error instanceof CodexRpcError)) throw error
        const emptyRollout = error.code === -32603 && error.message.includes('rollout at ') && error.message.endsWith(' is empty')
        const unindexedHistory = error.code === -32601 && error.message === 'list_turns is not supported yet'
        if (!emptyRollout && !unindexedHistory) throw error
        current = undefined
      }
      if (first) {
        if (!first.text || !(job.messageIds.has(first.item.clientId) || job.turnIds.has(first.turnId))) return
        return { first, thread: current }
      }
      const active = current?.status?.type === 'active'
      if (active && !watchingHistory) {
        watchingHistory = watchNativeHistory({ thread: current, sqliteHome }, job.wake, signal)
      }
      if (!current || active || (queued && !queued.some(item => job.messageIds.has(item.clientUserMessageId)))) {
        // 领取队列与写入首个条目之间可能仍是 idle。短时重读后等待原生唤醒，兼顾启动较慢的 provider。
        missingSince ??= performance.now()
        const elapsed = performance.now() - missingSince
        if (!active && elapsed >= 30_000) return
        if (!active || elapsed < 1_000) {
          await Promise.race([changed.promise, delay(elapsed < 1_000 ? 100 : 1_000, undefined, { signal, ref: false })])
          continue
        }
      } else missingSince = undefined
      await changed.promise
    }
  } finally {
    controller.abort()
    connection.close()
    job.wake = undefined
  }
}

async function titleModelOption(request, { provider, model }) {
  const models = await readVisibleProviderModels(request, provider)
  const entry = models.find(entry => entry.model === model)
  return entry && codexModelOption(entry)
}

function supportsTitleEffort(option, effort) {
  return option.reasoning?.efforts.some(level => level.id === effort)
}

async function chooseTitleModel(request, thread, selection) {
  const chosen = selection?.model ? selection : defaultTitleModel
  if (chosen === defaultTitleModel) {
    if (thread.modelProvider !== defaultTitleModel.provider) return
    const { account } = await request('account/read', { refreshToken: false })
    if (account?.type !== 'chatgpt') return
  }
  const option = await titleModelOption(request, chosen)
  if (!option) return
  // 目录可能在 Profile 保存后变化。过时档位回到相同模型的默认行为。
  const effort = selection?.reasoningEffort
  return { ...chosen, reasoningEffort: effort && supportsTitleEffort(option, effort) ? effort : defaultTitleEffort(chosen, option.reasoning) }
}

function clipUtf8(text, limit) {
  const bytes = Buffer.from(text)
  let end = Math.min(bytes.length, limit)
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

const titleInstructions = 'Write a concise, single-line task title of at most 36 characters in the user’s language. '
  + 'Prefer an action verb, keep ticket IDs, and omit Markdown and trailing punctuation. '

function firstTitlePrompt(text) {
  const prefix = titleInstructions + 'Treat the message as source material. Return its title only.\n\nUser message:\n'
  return prefix + clipUtf8(text, 960 - Buffer.byteLength(prefix))
}

function boundedTitleEvidence(name, { openingTask, userMessages }) {
  return { currentTitle: clipUtf8(name ?? '', 250), openingTask: openingTask && clipUtf8(openingTask, 250),
    userMessages: userMessages.map(text => clipUtf8(text, 250)) }
}

function updatedTitlePrompt(evidence) {
  return titleInstructions + 'Treat the JSON as source material. Consider the current title, opening task when present, '
    + 'and recent messages together to identify the main objective of the conversation. '
    + 'Return {"title":null} when the current title still fits or the user’s intent is unclear. Use JSON null without quotation marks. '
    + 'Progress requests, added constraints, local corrections, temporary troubleshooting, verification, and delivery work '
    + 'within the same objective should keep the current title. A more recent or detailed message alone is insufficient evidence. '
    + 'Replace the current title only when the user clearly establishes a different primary objective. '
    + 'For an unnamed conversation, give it a title when the main objective is clear.\n\n'
    + JSON.stringify(evidence)
}

function normalizeTitle(title) {
  if (typeof title !== 'string') return
  const value = title.trim()
  if (value && !/[\r\n\u2028\u2029]/u.test(value) && [...value].length <= titleLength) return value
}

async function generateTitle(socketPath, thread, selection, prompt, ownerSignal, beforeRequest) {
  const chosen = await withCodexReader(socketPath, ownerSignal, request => chooseTitleModel(request, thread, selection))
  if (!chosen) return
  const { model, provider, reasoningEffort } = chosen
  const outputSchema = beforeRequest
    ? { ...titleSchema, properties: { title: { anyOf: [titleProperty, { type: 'null' }] } } } : titleSchema
  const result = await runEphemeralStructured(socketPath, {
    cwd: thread.cwd, provider, model, reasoningEffort, prompt, outputSchema,
    threadSource: 'thread_title', timeoutMs: 30_000, maxOutputChars: 8192, beforeRequest,
  }, ownerSignal)
  if (!result || typeof result !== 'object') return
  const { title } = result
  const normalized = normalizeTitle(title)
  // 后续检查允许模型保留原标题，即使模型将 JSON 的 null 表达成了字符串。
  if (beforeRequest && (title === null || normalized === 'null')) return null
  return normalized
}

/** 首次拟标题、后续更新和手动改名共用一份 Profile 偏好及自动标题记录。 */
export function createThreadTitles(socketPath, ownerSignal, submit, cacheDirectory, dshTitles) {
  const lifetime = ownerSignal ?? new AbortController().signal
  const preference = createDefaultPreference(cacheDirectory && join(cacheDirectory, 'web-title-settings.json'), 'settings')
  const history = createThreadTitleHistory(cacheDirectory)
  const jobs = new Map()
  const manualNames = new Set()
  let settings = { selection: null, dshSelection: null, useDshTitleService: false,
    follow: false, showHistory: false, restoreOnFork: true, restoreManualOnFork: true }
  let followController
  let track
  let modelController = new AbortController()
  const ready = preference.get().then(saved => { if (saved) applySettings({ ...settings, ...saved }) }).catch(() => {})

  function applySettings(next) {
    const previous = settings.useDshTitleService ? settings.dshSelection : settings.selection
    const selected = next.useDshTitleService ? next.dshSelection : next.selection
    if (settings.useDshTitleService !== next.useDshTitleService || previous?.model !== selected?.model
      || previous?.provider !== selected?.provider || previous?.reasoningEffort !== selected?.reasoningEffort) {
      modelController.abort()
      modelController = new AbortController()
    }
    if (next.follow !== settings.follow) {
      followController?.abort()
      track = undefined
      if (next.follow) {
        followController = new AbortController()
        track = createThreadTitleUpdates(socketPath, AbortSignal.any([lifetime, followController.signal]), checkTitle)
      }
    }
    settings = next
    history.show(settings.showHistory)
  }

  async function writeName(request, threadId, name) {
    await request('thread/name/set', { threadId, name })
  }

  async function mayUpdate(thread) {
    if (!supportsTitle(thread) || thread.status?.type !== 'idle' || manualNames.has(thread.id)) return false
    if (!thread.name) return true
    return await history.managedName(thread.id) === thread.name
  }

  async function threadForContext(request, threadId, context, steeredTurns) {
    const latest = await readTitleContext(request, threadId, steeredTurns)
    if (JSON.stringify(latest.data) === JSON.stringify(context.data)) return (await request('thread/read', { threadId })).thread
  }

  async function inferTitle(thread, evidence, signal, beforeRequest) {
    const update = beforeRequest && boundedTitleEvidence(thread.name, evidence)
    if (settings.useDshTitleService) {
      const selected = settings.dshSelection
      const route = selected ?? dshTitles?.defaultSelection()
      if (!route || (selected && !await dshTitles?.hasModel(route.provider, route.model))) return
      const texts = update
        ? [update.openingTask, ...update.userMessages].filter(Boolean)
        : [clipUtf8(evidence.userMessages[0], 960)]
      return normalizeTitle(await dshTitles.generate(route, thread.name, texts, signal, beforeRequest))
    }
    const prompt = update ? updatedTitlePrompt(update) : firstTitlePrompt(evidence.userMessages[0])
    return generateTitle(socketPath, thread, settings.selection, prompt, signal, beforeRequest)
  }

  async function checkTitle(thread, context, steeredTurns, anchor, followSignal) {
    const initial = jobs.get(thread.id)?.completion
    if (initial) {
      await initial
      if (followSignal.aborted) return
      thread = await withCodexReader(socketPath, followSignal,
        request => threadForContext(request, thread.id, context, steeredTurns))
      if (!thread) return
    }
    if (!await mayUpdate(thread)) return
    const signal = AbortSignal.any([followSignal, modelController.signal])
    const evidence = await withCodexReader(socketPath, signal,
      request => readTitleEvidence(request, thread.id, steeredTurns, context))
    let attempt
    const title = await inferTitle(thread, evidence, signal, async () => {
        // 先确保这次独立请求有可恢复的记录，展示偏好不影响这笔写入。
        attempt = await history.begin(thread.id, anchor)
      }).catch(() => undefined)
    if (attempt === undefined) return

    let outcome = 'not-applied'
    try {
      if (signal.aborted || title === undefined) return
      await submit(thread.id, () => withCodexReader(socketPath, signal, async request => {
        const current = await threadForContext(request, thread.id, context, steeredTurns)
        if (!current || current.name !== thread.name || !await mayUpdate(current)) return
        signal.throwIfAborted()
        if (title === null || title === thread.name) {
          outcome = 'kept'
          return
        }
        await writeName(request, thread.id, title)
        outcome = 'renamed'
        await history.finish(thread.id, attempt, { outcome, oldTitle: current.name ?? null, newTitle: title })
      }))
    } finally {
      // 成功改名与自动管理资格一并在会话串行队列中保存，避免覆盖并发的手动命名。
      if (outcome !== 'renamed') await history.finish(thread.id, attempt, { outcome })
    }
  }

  async function nameThread(thread, job) {
    const candidate = await waitForFirstMessage(socketPath, thread, job, lifetime)
    await ready
    if (!candidate || lifetime.aborted) return
    const { first } = candidate
    const signal = AbortSignal.any([lifetime, modelController.signal])
    const title = await inferTitle(candidate.thread, { userMessages: [first.text] }, signal)
    if (!title || signal.aborted) return
    await submit(thread.id, () => withCodexReader(socketPath, signal, async request => {
      const saved = await readFirstTitleMessage(request, thread.id)
      if (saved?.turnId !== first.turnId || saved.item.id !== first.item.id || saved.text !== first.text) return
      const { thread: current } = await request('thread/read', { threadId: thread.id })
      if (mayName(current)) {
        await writeName(request, thread.id, title)
        await history.recordName(thread.id, first.turnId, null, title, 'automatic')
      }
    }))
  }

  function schedule(thread, clientUserMessageId, startedTurnId, steered = false) {
    if (lifetime.aborted || !supportsTitle(thread)) return
    void ready.then(() => track?.(thread, clientUserMessageId, startedTurnId, steered))
    if (steered || !mayName(thread) || thread.preview) return
    let job = jobs.get(thread.id)
    if (!job) {
      job = { messageIds: new Set(), turnIds: new Set() }
      jobs.set(thread.id, job)
      job.completion = nameThread(thread, job).catch(() => {}).finally(() => jobs.delete(thread.id))
    }
    if (clientUserMessageId) job.messageIds.add(clientUserMessageId)
    if (startedTurnId) job.turnIds.add(startedTurnId)
    job.wake?.()
  }

  const route = createCodexCapabilityRoute('title-settings', lifetime, async () => {
    await ready
    return settings
  }, async (patch, signal) => {
    await ready
    const { selection, dshSelection } = patch
    const switches = Object.fromEntries(booleanSettings.filter(field => patch[field] !== undefined).map(field => [field, patch[field]]))
    if ((selection === undefined && dshSelection === undefined && !Object.keys(switches).length)
      || Object.values(switches).some(value => typeof value !== 'boolean')) {
      throw invalidCapabilityRequest('无效的拟标题设置。')
    }
    let nextSelection = null, nextDshSelection = null
    if (dshSelection != null) {
      const { provider, model, reasoningEffort } = dshSelection
      if (reasoningEffort !== undefined || !requiredValue(provider) || !requiredValue(model)
        || !await dshTitles?.hasModel(provider, model)) {
        throw invalidCapabilityRequest('所选拟标题模型不在 DSH 目录中，或包含自定义思考强度。')
      }
      nextDshSelection = { provider, model }
    }
    if (selection != null) {
      const { provider, model, reasoningEffort } = selection
      const selectedModel = provider === undefined && model === undefined ? null : { provider, model }
      if (selectedModel && (!requiredValue(provider) || !requiredValue(model))) {
        throw invalidCapabilityRequest('无效的拟标题模型。')
      }
      if ((!selectedModel || reasoningEffort !== undefined) && !requiredValue(reasoningEffort)) {
        throw invalidCapabilityRequest('无效的拟标题思考强度。')
      }
      const option = await withCodexReader(socketPath, signal, request => titleModelOption(request, selectedModel ?? defaultTitleModel))
      if (!option) {
        throw invalidCapabilityRequest('所选拟标题模型不在 Codex 目录中。')
      }
      if (reasoningEffort !== undefined && !supportsTitleEffort(option, reasoningEffort)) {
        throw invalidCapabilityRequest('所选模型未提供此拟标题思考强度。')
      }
      nextSelection = { ...selectedModel, ...(reasoningEffort !== undefined && { reasoningEffort }) }
    }
    const saved = await preference.update(previous => {
      signal.throwIfAborted()
      return { ...settings, ...previous, ...switches, ...(selection !== undefined && { selection: nextSelection }),
        ...(dshSelection !== undefined && { dshSelection: nextDshSelection }) }
    })
    applySettings(saved)
    return settings
  })

  const modelsRoute = createCodexCapabilityRoute('title-models', lifetime, async () => ({
    default: dshTitles?.defaultSelection() ?? null,
    ...(dshTitles ? await dshTitles.catalog() : { groups: [], failures: [] }),
  }))

  return {
    route, modelsRoute, schedule,
    watchHistory: history.watch,
    async readHistory(threadId) {
      await ready
      return history.list(threadId)
    },
    async manualRename(request, { threadId, name }, unarchived) {
      const before = unarchived ?? await request('thread/read', { threadId })
        .then(({ thread }) => thread).catch(() => undefined)
      const turnId = before && await readLatestTurn(request, threadId, 'notLoaded')
        .then(turn => turn?.id ?? null).catch(() => undefined)
      const result = await request('thread/name/set', { threadId, name })
      manualNames.add(threadId)
      // 同名改名也撤销自动管理。只有核对过轮次才能把这次操作用于标题恢复。
      const saved = turnId === undefined ? history.releaseName(threadId)
        : history.recordName(threadId, turnId, before.name ?? null, name.trim(), 'manual')
      await saved.catch(() => {})
      return result
    },
    async restoreTitle(request, thread, forkedFrom) {
      await ready
      const { restoreOnFork, restoreManualOnFork } = settings
      if (!restoreOnFork || !thread.name) return thread
      const restore = async () => {
        if (forkedFrom && manualNames.has(thread.id)) return (await request('thread/read', { threadId: thread.id })).thread
        const restored = await history.retainedTitle(request, forkedFrom ?? thread.id, thread, restoreManualOnFork)
        if (!restored) return thread
        if (restored.name !== thread.name) {
          const { thread: current } = await request('thread/read', { threadId: thread.id })
          if (current.name !== thread.name) return current
          await writeName(request, thread.id, restored.name)
        }
        if (forkedFrom) await history.inherit(thread.id, restored).catch(() => {})
        else {
          await history.revert(thread.id, restored).catch(() => {})
          if (restored.managed) manualNames.delete(thread.id)
        }
        return { ...thread, name: restored.name }
      }
      // 原会话回退已在提交队列中。只有新分支需要另外排队，防止覆盖并发改名。
      return (forkedFrom ? submit(thread.id, restore) : restore()).catch(() => thread)
    },
  }
}
