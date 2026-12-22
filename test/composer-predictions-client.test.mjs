import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import {
  bindPredictionKeyboard, canDisplayPrediction, createSessionPredictionTracker, isInputStateEmpty,
  isMobilePredictionDevice, isPredictionEligible,
} from '../src/client/native-dsh/composer-predictions-state.js'
import { normalizePredictionEntry } from '../src/shared/composer-predictions.js'

function baseContext(overrides = {}) {
  return {
    enabled: true,
    sessionState: {
      openState: 'open',
      running: false,
      localDraft: false,
      archived: false,
      removed: false,
      subagent: null,
      canAcceptDirectInput: true,
      planChanging: false,
      live: {
        mode: 'live',
        status: { type: 'idle' },
        lastTurnStatus: 'completed',
        lastTurnId: 'turn-1',
        lastTurnHasAssistant: true,
        hasCompaction: false,
        activeTurnId: undefined,
      },
    },
    planActive: false,
    queuedCount: 0,
    pendingInteractions: 0,
    modelSelection: { provider: 'openai', model: 'gpt-6.3-astra' },
    inputState: { phase: 'plain', draft: '', attachmentIds: [] },
    goalActive: false,
    ...overrides,
  }
}

test('isPredictionEligible 严格排除冷会话、历史模式、已压缩、子智能体、Plan 模式和非空输入', () => {
  assert.equal(isPredictionEligible(baseContext()), true)
  assert.equal(isPredictionEligible(baseContext({ enabled: false })), false)
  assert.equal(isPredictionEligible(baseContext({ planActive: true })), false)
  assert.equal(isPredictionEligible(baseContext({ queuedCount: 1 })), false)
  assert.equal(isPredictionEligible(baseContext({ pendingInteractions: 1 })), false)
  assert.equal(isPredictionEligible(baseContext({ goalActive: true })), false)
  assert.equal(isPredictionEligible(baseContext({ modelSelection: { provider: 'anthropic' } })), false)
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: '', attachmentIds: [] }), true)
  assert.equal(isInputStateEmpty({ phase: 'idle', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'sending', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'submitting', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'adjudicating', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'claimed', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: 'hello', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: '', attachmentIds: ['a1'] }), false)
  assert.equal(isInputStateEmpty(undefined), false)

  assert.equal(isPredictionEligible(baseContext({ inputState: { phase: 'idle', draft: '', attachmentIds: [] } })), false)
  assert.equal(isPredictionEligible(baseContext({ inputState: { phase: 'sending', draft: '', attachmentIds: [] } })), false)
  assert.equal(isPredictionEligible(baseContext({ inputState: { phase: 'plain', draft: 'hi', attachmentIds: [] } })), false)
  assert.equal(isPredictionEligible(baseContext({ inputState: { phase: 'plain', draft: '', attachmentIds: ['a1'] } })), false)

  const ctx = baseContext()
  assert.equal(isPredictionEligible({ ...ctx, sessionState: { ...ctx.sessionState, subagent: { address: {} } } }), false)
  assert.equal(isPredictionEligible({ ...ctx, sessionState: { ...ctx.sessionState, archived: true } }), false)
  assert.equal(isPredictionEligible({ ...ctx, sessionState: { ...ctx.sessionState, live: { ...ctx.sessionState.live, status: { type: 'notLoaded' } } } }), false)
  assert.equal(isPredictionEligible({ ...ctx, sessionState: { ...ctx.sessionState, live: { ...ctx.sessionState.live, mode: 'history' } } }), false)
  assert.equal(isPredictionEligible({ ...ctx, sessionState: { ...ctx.sessionState, live: { ...ctx.sessionState.live, hasCompaction: true } } }), false)
})

test('打开历史会话与冷会话不触发预测，实时新轮次完成后触发且输入/关闭时中止', async () => {
  const calls = []
  const observed = []
  let pendingResolve
  let current = baseContext()
  const withLatest = value => ({ ...value, readLatest: () => current })

  const tracker = createSessionPredictionTracker({
    threadId: 'thread-1',
    requestPrediction: (params, signal) => {
      const entry = { params, aborted: false }
      signal.addEventListener('abort', () => { entry.aborted = true }, { once: true })
      calls.push(entry)
      return new Promise(resolve => { pendingResolve = resolve })
    },
    onChange: next => observed.push(next),
  })

  // 1. 首次打开已有历史轮次的会话：仅记录基线，绝不触发。
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 0)

  // 2. 相同轮次再次同步状态（如重连）：仍不触发。
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 0)

  // 3. 新轮次运行中 -> 正常完成：触发一次 live 预测。
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      running: true,
      live: { ...current.sessionState.live, status: { type: 'active' }, lastTurnStatus: 'inProgress', lastTurnId: 'turn-2', activeTurnId: 'turn-2' },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 0)

  current = baseContext({
    sessionState: {
      ...current.sessionState,
      running: false,
      live: { ...current.sessionState.live, status: { type: 'idle' }, lastTurnStatus: 'completed', lastTurnId: 'turn-2', activeTurnId: undefined, lastTurnHasAssistant: true },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, { threadId: 'thread-1', expectedTurnId: 'turn-2' })

  // 在途期间线程后台卸载为 notLoaded 时不中止请求，返回后仍可正常展示并缓存。
  current = {
    ...current,
    sessionState: {
      ...current.sessionState,
      live: { ...current.sessionState.live, status: { type: 'notLoaded' } },
    },
  }
  tracker.evaluate(withLatest(current))
  assert.equal(calls[0].aborted, false)

  pendingResolve({ suggestion: '运行一下测试' })
  await Promise.resolve()
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-2' })
  current = {
    ...current,
    sessionState: {
      ...current.sessionState,
      live: { ...current.sessionState.live, status: { type: 'idle' } },
    },
  }

  // 4. 用户开始输入 -> 暂时隐藏预测但不丢弃缓存，删空后恢复显示。
  current = baseContext({
    sessionState: current.sessionState,
    inputState: { phase: 'plain', draft: 'a', attachmentIds: [] },
  })
  tracker.evaluate(withLatest(current))
  assert.equal(tracker.getActive(), null)
  assert.deepEqual(tracker.getCached(), { text: '运行一下测试', turnId: 'turn-2' })

  current = baseContext({
    sessionState: current.sessionState,
    inputState: { phase: 'plain', draft: '', attachmentIds: [] },
  })
  tracker.evaluate(withLatest(current))
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-2' })

  // 4b. 会话后台卸载为 notLoaded 时仍保留并继续展示已获得的预测。
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      live: { ...current.sessionState.live, status: { type: 'notLoaded' } },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-2' })

  // 5. 下一轮在途预测期间用户切进 Plan 模式 -> 立即中止请求，迟到响应被忽略。
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      running: true,
      live: { ...current.sessionState.live, status: { type: 'active' }, lastTurnStatus: 'inProgress', lastTurnId: 'turn-3', activeTurnId: 'turn-3' },
    },
  })
  tracker.evaluate(withLatest(current))
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      running: false,
      live: { ...current.sessionState.live, status: { type: 'idle' }, lastTurnStatus: 'completed', lastTurnId: 'turn-3', activeTurnId: undefined, lastTurnHasAssistant: true },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 2)

  current = baseContext({ sessionState: current.sessionState, planActive: true })
  tracker.evaluate(withLatest(current))
  assert.equal(calls[1].aborted, true)
  pendingResolve({ suggestion: '迟到的建议' })
  await Promise.resolve()
  assert.equal(tracker.getActive(), null)

  // 6. 已压缩会话即使完成新轮次也不触发。
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      live: { ...current.sessionState.live, lastTurnId: 'turn-4', hasCompaction: true },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 2)
  assert.equal(observed.at(-1), null)
})

test('预测缓存支持异步从 Host 恢复、跨挂载复用以及在接受/忽略/新轮次/压缩时精确清除', () => {
  assert.deepEqual(normalizePredictionEntry({ turnId: 't1', text: '  保留  ', updatedAt: 10 }), { turnId: 't1', text: '保留', updatedAt: 10 })
  assert.equal(normalizePredictionEntry({ turnId: '', text: 'x' }), null)
  assert.equal(normalizePredictionEntry({ turnId: 't2', text: '   ' }), null)
  assert.equal(normalizePredictionEntry(null), null)

  // 重新打开会话时若 Host 异步返回同轮次缓存，直接展示且不发起新请求；dispose 不清除 Host 缓存。
  const calls = []
  const cachedWrites = []
  const coldState = baseContext({
    sessionState: {
      ...baseContext().sessionState,
      live: { ...baseContext().sessionState.live, status: { type: 'notLoaded' }, mode: 'history' },
    },
  })
  const tracker = createSessionPredictionTracker({
    threadId: 'thread-cached',
    onCacheChange: (next, clearedTurnId) => cachedWrites.push([next, clearedTurnId]),
    requestPrediction: params => { calls.push(params); return { suggestion: '不应调用' } },
    onChange: () => {},
  })
  assert.equal(canDisplayPrediction(coldState), true)
  assert.equal(isPredictionEligible(coldState), false)
  tracker.evaluate(coldState)
  assert.equal(tracker.getActive(), null)
  tracker.hydrateCached({ turnId: 'turn-1', text: '已缓存建议' })
  assert.equal(calls.length, 0)
  assert.deepEqual(tracker.getActive(), { text: '已缓存建议', turnId: 'turn-1' })

  // 迟到的旧轮次缓存不会被采纳。
  const trackerOld = createSessionPredictionTracker({
    threadId: 'thread-old',
    requestPrediction: params => { calls.push(params); return { suggestion: '不应调用' } },
    onChange: () => {},
  })
  trackerOld.evaluate(coldState)
  trackerOld.hydrateCached({ turnId: 'turn-0', text: '旧建议' })
  assert.equal(trackerOld.getActive(), null)

  // dispose 仅隐藏展示，不清持久缓存。
  tracker.dispose()
  assert.deepEqual(cachedWrites, [[{ text: '已缓存建议', turnId: 'turn-1' }, undefined]])

  // dismiss 会携带 turnId 通知清除持久缓存，且之后迟到的 hydrate 不会让它复活。
  const tracker2 = createSessionPredictionTracker({
    threadId: 'thread-cached',
    initialCached: { turnId: 'turn-1', text: '已缓存建议' },
    onCacheChange: (next, clearedTurnId) => cachedWrites.push([next, clearedTurnId]),
    requestPrediction: params => { calls.push(params); return { suggestion: '不应调用' } },
    onChange: () => {},
  })
  tracker2.evaluate(coldState)
  tracker2.dismiss()
  tracker2.hydrateCached({ turnId: 'turn-1', text: '不应复活' })
  assert.equal(tracker2.getActive(), null)
  assert.deepEqual(cachedWrites.at(-1), [null, 'turn-1'])
})

test('打开时已在运行中的会话在当前轮次完成后正常触发预测', async () => {
  const calls = []
  let current = baseContext({
    sessionState: {
      ...baseContext().sessionState,
      running: true,
      live: {
        ...baseContext().sessionState.live,
        status: { type: 'active' },
        lastTurnStatus: 'inProgress',
        lastTurnId: 'turn-live',
        activeTurnId: 'turn-live',
      },
    },
  })
  const withLatest = value => ({ ...value, readLatest: () => current })
  const tracker = createSessionPredictionTracker({
    threadId: 'thread-live',
    requestPrediction: async params => {
      calls.push(params)
      return { suggestion: '继续核对结果' }
    },
    onChange: () => {},
  })

  tracker.evaluate(withLatest(current))
  assert.equal(calls.length, 0)

  current = baseContext({
    sessionState: {
      ...current.sessionState,
      running: false,
      live: {
        ...current.sessionState.live,
        status: { type: 'idle' },
        lastTurnStatus: 'completed',
        lastTurnId: 'turn-live',
        lastTurnHasAssistant: true,
        activeTurnId: undefined,
      },
    },
  })
  tracker.evaluate(withLatest(current))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [{ threadId: 'thread-live', expectedTurnId: 'turn-live' }])
  assert.deepEqual(tracker.getActive(), { text: '继续核对结果', turnId: 'turn-live' })
})

function fakeRoot() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event) {
      const full = {
        defaultPrevented: false,
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault() { this.defaultPrevented = true },
        ...event,
      }
      for (const fn of listeners.get(type) ?? []) fn(full)
      return full
    },
  }
}

test('桌面端 Tab、移动端 Space（含 beforeinput）接受预测，Esc 忽略，不抢占菜单与输入法', () => {
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: true }) }, { userAgent: '' }), true)
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: false }) }, { userAgent: '' }), false)
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: false }) }, { userAgent: 'iPhone' }), true)

  // 桌面端：Tab 接受，Space 不拦截，已 defaultPrevented（菜单消费）和 isComposing 不拦截，Esc 忽略。
  let prediction = { text: '继续实现', turnId: 't1' }
  let empty = true
  const accepted = []
  let dismissed = 0
  const root = fakeRoot()
  const editor = {
    registerRootListener(fn) {
      fn(root, null)
      return () => fn(null, root)
    },
  }
  const unbindDesktop = bindPredictionKeyboard({
    editor,
    getPrediction: () => prediction,
    isInputEmpty: () => empty,
    accept: text => { accepted.push(text); prediction = null },
    dismiss: () => { dismissed++; prediction = null },
    mobile: false,
  })

  assert.equal(root.dispatch('keydown', { key: ' ' }).defaultPrevented, false)
  assert.equal(root.dispatch('keydown', { key: 'Tab', defaultPrevented: true }).defaultPrevented, true)
  assert.equal(accepted.length, 0)
  assert.equal(root.dispatch('keydown', { key: 'Tab', isComposing: true }).defaultPrevented, false)
  assert.equal(accepted.length, 0)
  assert.equal(root.dispatch('keydown', { key: 'Tab', shiftKey: true }).defaultPrevented, false)
  assert.equal(accepted.length, 0)

  const tab = root.dispatch('keydown', { key: 'Tab' })
  assert.equal(tab.defaultPrevented, true)
  assert.deepEqual(accepted, ['继续实现'])

  prediction = { text: '另一条', turnId: 't2' }
  const esc = root.dispatch('keydown', { key: 'Escape' })
  assert.equal(esc.defaultPrevented, true)
  assert.equal(dismissed, 1)
  unbindDesktop()

  // 移动端：Space（keydown 或 beforeinput insertText ' '）接受，Tab 不拦截。
  prediction = { text: '手机端建议', turnId: 't3' }
  const mobileAccepted = []
  const unbindMobile = bindPredictionKeyboard({
    editor,
    getPrediction: () => prediction,
    isInputEmpty: () => empty,
    accept: text => { mobileAccepted.push(text); prediction = null },
    dismiss: () => { prediction = null },
    mobile: true,
  })
  assert.equal(root.dispatch('keydown', { key: 'Tab' }).defaultPrevented, false)
  const space = root.dispatch('keydown', { key: ' ' })
  assert.equal(space.defaultPrevented, true)
  assert.deepEqual(mobileAccepted, ['手机端建议'])

  prediction = { text: '软键盘空格建议', turnId: 't4' }
  const beforeInput = root.dispatch('beforeinput', { inputType: 'insertText', data: ' ' })
  assert.equal(beforeInput.defaultPrevented, true)
  assert.deepEqual(mobileAccepted, ['手机端建议', '软键盘空格建议'])

  // 非空输入不拦截 Space。
  prediction = { text: '不应触发', turnId: 't5' }
  empty = false
  assert.equal(root.dispatch('keydown', { key: ' ' }).defaultPrevented, false)
  unbindMobile()
})

test('installComposerPredictions 注册设置开关并按预测状态动态挂卸载 conversation.input.placeholder', async t => {
  const storeUrl = `data:text/javascript,${encodeURIComponent(`
    export function createSnapshotStore(initial) {
      let value = initial
      const listeners = new Set()
      const set = next => { value = next; for (const fn of [...listeners]) fn() }
      return {
        getSnapshot: () => value,
        subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        set,
        update(edit) { const next = structuredClone(value); edit(next); set(next) },
      }
    }
  `)}`
  const primitivesUrl = `data:text/javascript,${encodeURIComponent(`
    export const Button = 'button'
    export const Switch = 'switch'
    export const ShortcutKeys = 'shortcut-keys'
  `)}`
  const codexSettingsUrl = `data:text/javascript,${encodeURIComponent(`
    export const codexSettingsItem = 'settings.codex.item'
    export function createCodexPreference() {
      let value = { value: { enabled: true }, error: '', saving: false }
      const listeners = new Set()
      return {
        store: {
          getSnapshot: () => value,
          subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        },
        load: async () => {},
        save: async write => { const next = await write(); value = { value: next, error: '', saving: false }; for (const fn of listeners) fn(); return true },
      }
    }
  `)}`
  const apiUrl = `data:text/javascript,${encodeURIComponent(`
    export async function requestComposerPrediction(params) {
      return { suggestion: '下一步跑构建', sourceTurnId: params.expectedTurnId }
    }
    export async function readComposerPrediction() { return { prediction: null } }
    export async function clearComposerPrediction() { return { cleared: true } }
    export async function writeCodexCapability(_, body) { return body }
  `)}`

  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-store') return { shortCircuit: true, url: storeUrl }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { shortCircuit: true, url: primitivesUrl }
      if (specifier === './codex-settings.jsx') return { shortCircuit: true, url: codexSettingsUrl }
      if (specifier === '../api.js') return { shortCircuit: true, url: apiUrl }
      if (specifier.endsWith('.module.css')) return { shortCircuit: true, url: 'data:text/javascript,export default new Proxy({}, { get: (_, k) => String(k) })' }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.endsWith('.jsx')) return next(url, context)
      const { code } = transformSync(readFileSync(fileURLToPath(url), 'utf8'), { loader: 'jsx', jsx: 'automatic' })
      return { shortCircuit: true, format: 'module', source: code }
    },
  })
  t.after(() => hook.deregister())

  const { installComposerPredictions } = await import('../src/client/native-dsh/composer-predictions.jsx')

  const registered = new Map()
  const cleanups = []
  let provider
  const slots = {
    inject(_name, fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    register(entry, component) {
      const key = `${entry.name}:${entry.id}`
      registered.set(key, { entry, component })
      return () => registered.delete(key)
    },
  }
  const makeStore = initial => {
    let val = initial
    const ls = new Set()
    return {
      getSnapshot: () => val,
      subscribe: fn => { ls.add(fn); return () => ls.delete(fn) },
      set(next) { val = next; for (const fn of [...ls]) fn() },
    }
  }
  const sessionStore = makeStore(baseContext().sessionState)
  const inputState = makeStore({ phase: 'plain', draft: '', attachmentIds: [] })
  const drafts = []
  const root = fakeRoot()
  const input = {
    state: inputState,
    editor: { registerRootListener: fn => { fn(root, null); return () => fn(null, root) } },
    actions: { setDraft: text => drafts.push(text) },
    focus() {},
  }
  const ctx = {
    effect: fn => { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop) },
    locale: { register: () => () => {} },
    slots,
    inject(_deps, fn) {
      fn({
        slots,
        conversation: { input: { for: () => input } },
        sessions: {},
        uiSession: { provide: p => { provider = p } },
      })
    },
  }

  installComposerPredictions(ctx, new AbortController().signal, id => id === 'codex:t1', id => id.replace(/^codex:/, ''))
  assert.ok(registered.has('settings.codex.item:codex-composer-predictions'))

  const bindingCleanups = []
  provider.resolve({
    sessionId: 'codex:t1',
    ctx: { effect: fn => { const stop = fn(); if (typeof stop === 'function') bindingCleanups.push(stop) } },
    session: {
      ...sessionStore,
      projections: { faceOf: () => makeStore(undefined) },
    },
  })

  // 打开历史会话时无 placeholder 占位登记（交回 DSH 原生 fallback）。
  assert.equal(registered.has('conversation.input.placeholder:codex-composer-predictions:codex:t1'), false)

  // 实时新轮次运行 -> 完成，触发预测并登记 chain 插槽。
  sessionStore.set({
    ...sessionStore.getSnapshot(),
    running: true,
    live: { ...sessionStore.getSnapshot().live, status: { type: 'active' }, lastTurnStatus: 'inProgress', lastTurnId: 'turn-2', activeTurnId: 'turn-2' },
  })
  sessionStore.set({
    ...sessionStore.getSnapshot(),
    running: false,
    live: { ...sessionStore.getSnapshot().live, status: { type: 'idle' }, lastTurnStatus: 'completed', lastTurnId: 'turn-2', activeTurnId: undefined, lastTurnHasAssistant: true },
  })
  await new Promise(resolve => setImmediate(resolve))

  const holder = registered.get('conversation.input.placeholder:codex-composer-predictions:codex:t1')
  assert.ok(holder)
  const matched = holder.entry.select({ sessionId: 'codex:t1' })
  assert.deepEqual(matched, { text: '下一步跑构建', turnId: 'turn-2' })
  assert.equal(holder.entry.select({ sessionId: 'other' }), null)
  const rendered = holder.component({ matched, mobile: false })
  assert.equal(rendered.props.children[0].props.children, '下一步跑构建')
  assert.deepEqual(rendered.props.children[1].props.keys, ['Tab'])
  assert.equal(rendered.props.children[1].props.variant, 'plain')
  const renderedMobile = holder.component({ matched, mobile: true })
  assert.deepEqual(renderedMobile.props.children[1].props.keys, ['Space'])
  assert.equal(renderedMobile.props.children[1].props.variant, 'plain')

  // 按 Tab 接受后填入草稿并立即卸载 placeholder chain 登记。
  const tab = root.dispatch('keydown', { key: 'Tab' })
  assert.equal(tab.defaultPrevented, true)
  assert.deepEqual(drafts, ['下一步跑构建'])
  assert.equal(registered.has('conversation.input.placeholder:codex-composer-predictions:codex:t1'), false)

  // 输入非空时暂时隐藏且不拦截 Tab；删空后恢复显示。
  sessionStore.set({
    ...sessionStore.getSnapshot(),
    running: true,
    live: { ...sessionStore.getSnapshot().live, status: { type: 'active' }, lastTurnStatus: 'inProgress', lastTurnId: 'turn-3', activeTurnId: 'turn-3' },
  })
  sessionStore.set({
    ...sessionStore.getSnapshot(),
    running: false,
    live: { ...sessionStore.getSnapshot().live, status: { type: 'idle' }, lastTurnStatus: 'completed', lastTurnId: 'turn-3', activeTurnId: undefined, lastTurnHasAssistant: true },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(registered.has('conversation.input.placeholder:codex-composer-predictions:codex:t1'))
  inputState.set({ phase: 'plain', draft: 'x', attachmentIds: [] })
  assert.equal(registered.has('conversation.input.placeholder:codex-composer-predictions:codex:t1'), false)
  assert.equal(root.dispatch('keydown', { key: 'Tab' }).defaultPrevented, false)
  inputState.set({ phase: 'plain', draft: '', attachmentIds: [] })
  assert.ok(registered.has('conversation.input.placeholder:codex-composer-predictions:codex:t1'))

  for (const stop of [...bindingCleanups, ...cleanups]) stop()
})
