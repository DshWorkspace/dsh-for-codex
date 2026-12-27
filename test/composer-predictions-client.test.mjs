import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import {
  bindPredictionKeyboard, bindPredictionSubmit, canDisplayPrediction, createSessionPredictionTracker, isInputStateEmpty,
  isMobilePredictionDevice,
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

test('canDisplayPrediction 与 isInputStateEmpty 对齐真实 DSH InputState 契约并允许 notLoaded/历史态复用', () => {
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: '', attachmentIds: [] }), true)
  assert.equal(isInputStateEmpty({ phase: 'idle', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'sending', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'submitting', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'adjudicating', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'claimed', draft: '', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: 'hello', attachmentIds: [] }), false)
  assert.equal(isInputStateEmpty({ phase: 'plain', draft: '', attachmentIds: ['a1'] }), false)
  assert.equal(isInputStateEmpty(undefined), false)

  assert.equal(canDisplayPrediction(baseContext()), true)
  assert.equal(canDisplayPrediction(baseContext({ enabled: false })), false)
  assert.equal(canDisplayPrediction(baseContext({ planActive: true })), false)
  assert.equal(canDisplayPrediction(baseContext({ queuedCount: 1 })), false)
  assert.equal(canDisplayPrediction(baseContext({ pendingInteractions: 1 })), false)
  assert.equal(canDisplayPrediction(baseContext({ goalActive: true })), false)
  assert.equal(canDisplayPrediction(baseContext({ modelSelection: { provider: 'anthropic' } })), false)
  assert.equal(canDisplayPrediction(baseContext({ inputState: { phase: 'idle', draft: '', attachmentIds: [] } })), false)
  assert.equal(canDisplayPrediction(baseContext({ inputState: { phase: 'sending', draft: '', attachmentIds: [] } })), false)
  assert.equal(canDisplayPrediction(baseContext({ inputState: { phase: 'plain', draft: 'hi', attachmentIds: [] } })), false)
  assert.equal(canDisplayPrediction(baseContext({ inputState: { phase: 'plain', draft: '', attachmentIds: ['a1'] } })), false)

  const ctx = baseContext()
  assert.equal(canDisplayPrediction({ ...ctx, sessionState: { ...ctx.sessionState, subagent: { address: {} } } }), false)
  assert.equal(canDisplayPrediction({ ...ctx, sessionState: { ...ctx.sessionState, archived: true } }), false)
  assert.equal(canDisplayPrediction({ ...ctx, sessionState: { ...ctx.sessionState, live: { ...ctx.sessionState.live, hasCompaction: true } } }), false)
  // 冷会话和历史模式仍可展示 Host 端已生成的同轮预测。
  assert.equal(canDisplayPrediction({ ...ctx, sessionState: { ...ctx.sessionState, live: { ...ctx.sessionState.live, status: { type: 'notLoaded' }, mode: 'history' } } }), true)
})

test('Host 推送预测在输入后删空、notLoaded、切走复用时保留，忽略/新轮次/压缩时清除', () => {
  assert.deepEqual(normalizePredictionEntry({ turnId: 't1', text: '  保留  ', updatedAt: 10 }), { turnId: 't1', text: '保留', updatedAt: 10 })
  assert.equal(normalizePredictionEntry({ turnId: '', text: 'x' }), null)
  assert.equal(normalizePredictionEntry({ turnId: 't2', text: '   ' }), null)
  assert.equal(normalizePredictionEntry(null), null)

  const cacheWrites = []
  let current = baseContext()
  const withLatest = value => ({ ...value, readLatest: () => current })
  const tracker = createSessionPredictionTracker({
    onChange: () => {},
    onCacheChange: (next, clearedTurnId) => cacheWrites.push([next, clearedTurnId]),
  })

  tracker.evaluate(withLatest(current))
  tracker.setPrediction({ turnId: 'turn-1', text: '运行一下测试' })
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-1' })

  // 输入文字 -> 暂时隐藏但保留缓存；删空 -> 立即恢复显示。
  current = baseContext({ inputState: { phase: 'plain', draft: 'a', attachmentIds: [] } })
  tracker.evaluate(withLatest(current))
  assert.equal(tracker.getActive(), null)
  assert.deepEqual(tracker.getCached(), { text: '运行一下测试', turnId: 'turn-1' })
  current = baseContext({ inputState: { phase: 'plain', draft: '', attachmentIds: [] } })
  tracker.evaluate(withLatest(current))
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-1' })

  // 后台卸载为 notLoaded -> 保持展示。
  current = baseContext({
    sessionState: {
      ...current.sessionState,
      live: { ...current.sessionState.live, status: { type: 'notLoaded' } },
    },
  })
  tracker.evaluate(withLatest(current))
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-1' })

  // 迟到的旧轮次缓存不会被采纳。
  tracker.hydrateCached({ turnId: 'turn-0', text: '旧建议' })
  assert.deepEqual(tracker.getActive(), { text: '运行一下测试', turnId: 'turn-1' })

  // dispose 只隐藏，不通知 Host 清缓存。
  const writesBeforeDispose = cacheWrites.length
  tracker.dispose()
  assert.equal(cacheWrites.length, writesBeforeDispose)

  // dismiss 通知 Host 按 turnId 精确清除，且之后重推同轮次不会复活。
  const tracker2 = createSessionPredictionTracker({
    initialCached: { turnId: 'turn-1', text: '运行一下测试' },
    onChange: () => {},
    onCacheChange: (next, clearedTurnId) => cacheWrites.push([next, clearedTurnId]),
  })
  tracker2.evaluate(withLatest(baseContext()))
  tracker2.dismiss()
  tracker2.setPrediction({ turnId: 'turn-1', text: '不应复活' })
  assert.equal(tracker2.getActive(), null)
  assert.deepEqual(cacheWrites.at(-1), [null, 'turn-1'])

  // 新轮次开始 -> 清除并通知 Host，且允许新轮次重新接收。
  tracker2.evaluate(baseContext({
    sessionState: {
      ...baseContext().sessionState,
      running: true,
      live: { ...baseContext().sessionState.live, status: { type: 'active' }, lastTurnId: 'turn-2', activeTurnId: 'turn-2' },
    },
  }))
  tracker2.evaluate(baseContext({
    sessionState: {
      ...baseContext().sessionState,
      running: false,
      live: { ...baseContext().sessionState.live, status: { type: 'idle' }, lastTurnId: 'turn-2', activeTurnId: undefined },
    },
  }))
  tracker2.setPrediction({ turnId: 'turn-2', text: '新轮次建议' })
  assert.deepEqual(tracker2.getActive(), { text: '新轮次建议', turnId: 'turn-2' })

  // 已压缩 -> 立即清除。
  tracker2.evaluate(baseContext({
    sessionState: {
      ...baseContext().sessionState,
      live: { ...baseContext().sessionState.live, lastTurnId: 'turn-2', hasCompaction: true },
    },
  }))
  assert.equal(tracker2.getActive(), null)
  assert.deepEqual(cacheWrites.at(-1), [null, 'turn-2'])
})

function fakeRoot() {
  const capture = new Map()
  const bubble = new Map()
  return {
    hasAttribute: () => false,
    addEventListener(type, fn, useCapture = false) {
      const listeners = useCapture ? capture : bubble
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn, useCapture = false) {
      const listeners = useCapture ? capture : bubble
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
        stopPropagation() { this.stopped = true },
        stopImmediatePropagation() { this.immediate = true },
        ...event,
      }
      for (const listeners of [capture, bubble]) {
        for (const fn of listeners.get(type) ?? []) {
          fn(full)
          if (full.immediate) return full
        }
        if (full.stopped) break
      }
      return full
    },
  }
}

test('桌面端 Tab、移动端 Space（含 beforeinput）接受预测，Esc 忽略，不抢占菜单与输入法', () => {
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: true }) }, { userAgent: '' }), true)
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: false }) }, { userAgent: '' }), false)
  assert.equal(isMobilePredictionDevice({ matchMedia: () => ({ matches: false }) }, { userAgent: 'iPhone' }), true)

  let prediction = { text: '继续实现', turnId: 't1' }
  let empty = true
  const accepted = []
  let dismissed = 0
  const root = fakeRoot()
  const editor = {
    isComposing: () => false,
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

  prediction = { text: '不应触发', turnId: 't5' }
  empty = false
  assert.equal(root.dispatch('keydown', { key: ' ' }).defaultPrevented, false)
  unbindMobile()
})

test('手机软键盘只发 beforeinput 时在 Lexical 写入前填入预测，其他输入仍交给编辑器', () => {
  const root = fakeRoot()
  let draft = ''
  let composing = false
  // DSH 先挂载 Lexical 的冒泡监听器，再通知 registerRootListener。
  // Lexical 自行编辑文档，不依赖浏览器的默认插入动作。
  root.addEventListener('beforeinput', event => {
    event.preventDefault()
    draft += event.data
  })
  const unbind = bindPredictionKeyboard({
    editor: {
      registerRootListener(fn) { fn(root, null); return () => fn(null, root) },
      isComposing: () => composing,
    },
    getPrediction: () => draft ? null : { text: '继续检查' },
    isInputEmpty: () => !draft,
    accept: text => { draft = text },
    mobile: true,
  })
  const insert = (data, options) => root.dispatch('beforeinput', { inputType: 'insertText', data, ...options })
  root.dispatch('keydown', { key: 'Unidentified', keyCode: 229 })
  assert.equal(insert(' ').defaultPrevented, true)
  assert.equal(draft, '继续检查')
  insert(' ')
  assert.equal(draft, '继续检查 ')

  draft = ''
  root.dispatch('keydown', { key: ' ', shiftKey: true })
  insert(' ')
  root.dispatch('keyup', { key: ' ' })
  assert.equal(draft, ' ')
  draft = ''
  insert(' ')
  assert.equal(draft, '继续检查')
  for (const options of [{ isComposing: true }, { inputType: 'insertFromPaste' }]) {
    draft = ''
    insert(' ', options)
    assert.equal(draft, ' ')
  }
  draft = ''
  composing = true
  insert(' ')
  assert.equal(draft, ' ')
  composing = false
  draft = ''
  insert('字')
  assert.equal(draft, '字')
  draft = ''
  unbind()
  insert(' ')
  assert.equal(draft, ' ')
})

function composerFixture() {
  const root = { hasAttribute: () => false }
  const editor = { getRootElement: () => root, isComposing: () => false }
  const button = { ...fakeRoot(), disabled: true, getAttribute: () => '发送消息' }
  const card = { contains: node => node === root || node === button, querySelectorAll: () => [button] }
  const element = { closest: () => card }
  return { element, editor, button, card }
}

test('仅在原生发送可用且预测仍显示时接受，保留普通提交和继续操作', async () => {
  const { element, editor, button, card } = composerFixture()
  const state = baseContext().inputState
  const submissions = []
  const input = {
    editor, state: { getSnapshot: () => state },
    submit(...args) { submissions.push([this.state.getSnapshot().draft, ...args]) },
  }
  const accept = () => { state.draft = '预测'; return true }
  // 没有发送权限或原生按钮用于继续时，不接管快捷键与按钮。
  assert.equal(bindPredictionSubmit(element, input, '继续', accept), undefined)
  assert.equal(button.disabled, true)
  const detach = bindPredictionSubmit(element, input, '发送消息', accept)
  input.submit('queue', 'click', true)
  assert.deepEqual(submissions.pop(), ['', 'queue', 'click', true])
  editor.isComposing = () => true
  button.dispatch('click', {})
  editor.isComposing = () => false
  input.submit('queue', 'enter')
  card.contains = node => node !== button
  await Promise.resolve()
  assert.deepEqual(submissions, [])
  card.contains = () => true
  state.attachmentIds = ['image']
  button.dispatch('click', {})
  state.attachmentIds = []
  state.draft = '用户消息'
  input.submit('queue', 'enter')
  assert.deepEqual(submissions.pop(), ['用户消息', 'queue', 'enter'])
  state.draft = ''
  input.submit('queue', 'enter')
  detach()
  await Promise.resolve()
  assert.equal(button.disabled, true)
  assert.equal(state.draft, '')
  assert.deepEqual(submissions, [])
  card.querySelectorAll = () => []
  assert.equal(bindPredictionSubmit(element, input, '发送消息', accept), undefined)
})

test('installComposerPredictions 在草稿编辑和发送失败后恢复原预测，忽略或新轮次开始时清除', async t => {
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
  const clearedCalls = []
  const apiUrl = `data:text/javascript,${encodeURIComponent(`
    export async function readComposerPrediction() { return { prediction: null } }
    export async function clearComposerPrediction(threadId, turnId) { globalThis.__predCleared.push([threadId, turnId]); return { cleared: true } }
    export async function writeCodexCapability(_, body) { return body }
  `)}`
  globalThis.__predCleared = clearedCalls
  t.after(() => { delete globalThis.__predCleared })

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
  const predictionStore = makeStore(undefined)
  const inputState = makeStore({ phase: 'plain', draft: '', attachmentIds: [] })
  const drafts = []
  const submissions = []
  const root = fakeRoot()
  const { element, editor, button } = composerFixture()
  const input = {
    state: inputState,
    editor: { ...editor, registerRootListener: fn => { fn(root, null); return () => fn(null, root) } },
    actions: { setDraft(text) {
      drafts.push(text)
      inputState.set({ ...inputState.getSnapshot(), draft: text })
    } },
    submit(mode, source) {
      submissions.push([this.state.getSnapshot().draft, mode, source])
      inputState.set({ ...inputState.getSnapshot(), phase: 'sending' })
    },
    focus() {},
  }
  const ctx = {
    effect: fn => { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop) },
    locale: { register: () => () => {}, bind: () => () => '发送消息' },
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
  const bindSession = () => provider.resolve({
    sessionId: 'codex:t1',
    ctx: { effect: fn => { const stop = fn(); if (typeof stop === 'function') bindingCleanups.push(stop) } },
    session: {
      ...sessionStore,
      projections: { faceOf: key => key === 'codexPrediction' ? predictionStore : makeStore(undefined) },
    },
  })
  bindSession()

  // 未收到预测前无占位登记（交回 DSH 原生 fallback）。
  const placeholderKey = 'conversation.input.placeholder:codex-composer-predictions:codex:t1'
  const visible = () => registered.get(placeholderKey)?.entry.select({ sessionId: 'codex:t1' })
  assert.equal(visible(), undefined)

  // Host 经 SSE 推送预测后立刻挂载占位。
  predictionStore.set({ text: '下一步跑构建', turnId: 'turn-1' })
  const holder = registered.get(placeholderKey)
  assert.ok(holder)
  const matched = holder.entry.select({ sessionId: 'codex:t1' })
  assert.deepEqual(matched, { text: '下一步跑构建', turnId: 'turn-1' })
  assert.equal(holder.entry.select({ sessionId: 'other' }), null)
  const rendered = holder.component({ matched, mobile: false })
  assert.equal(rendered.props.children[0].props.children, '下一步跑构建')
  assert.deepEqual(rendered.props.children[1].props.keys, ['Tab'])
  assert.equal(rendered.props.children[1].props.variant, 'plain')
  const renderedMobile = holder.component({ matched, mobile: true })
  assert.deepEqual(renderedMobile.props.children[0].props.keys, ['Space'])
  assert.equal(renderedMobile.props.children[0].props.variant, 'plain')
  assert.equal(renderedMobile.props.children[1], matched.text)

  // 输入非空时暂时隐藏，删空后立即恢复。
  inputState.set({ phase: 'plain', draft: 'x', attachmentIds: [] })
  assert.equal(visible(), undefined)
  inputState.set({ phase: 'plain', draft: '', attachmentIds: [] })
  assert.deepEqual(visible(), matched)

  // 填入并编辑后删空，无需 Host 重新推送就能继续使用原预测。
  const tab = root.dispatch('keydown', { key: 'Tab' })
  assert.equal(tab.defaultPrevented, true)
  assert.deepEqual(drafts, ['下一步跑构建'])
  assert.equal(visible(), undefined)
  input.actions.setDraft('下一步跑构建，再检查日志')
  assert.equal(visible(), undefined)
  input.actions.setDraft('')
  assert.deepEqual(visible(), matched)
  assert.deepEqual(clearedCalls, [])

  // 切到移动端后，软键盘 Space 填入也遵循相同的保留规则。
  for (const stop of bindingCleanups.splice(0)) stop()
  t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'iPhone' }))
  bindSession()
  assert.equal(root.dispatch('beforeinput', { inputType: 'insertText', data: ' ' }).defaultPrevented, true)
  assert.equal(inputState.getSnapshot().draft, matched.text)
  assert.equal(visible(), undefined)
  input.actions.setDraft('')
  assert.deepEqual(visible(), matched)
  assert.deepEqual(clearedCalls, [])
  assert.deepEqual(submissions, [])
  root.dispatch('keydown', { key: 'Escape' })
  assert.equal(visible(), undefined)
  assert.deepEqual(clearedCalls, [['t1', 'turn-1']])

  const mount = (turnId, text) => {
    const session = sessionStore.getSnapshot()
    sessionStore.set({ ...session, live: { ...session.live, lastTurnId: turnId } })
    inputState.set(baseContext().inputState)
    predictionStore.set({ text, turnId })
    const { entry, component } = registered.get(placeholderKey)
    const placeholder = component({ matched: entry.select({ sessionId: 'codex:t1' }), ...entry.inject() })
    const detach = placeholder.props.ref(element)
    assert.equal(button.disabled, false)
    assert.equal(inputState.getSnapshot().draft, '')
    return detach
  }
  const full = '完整发送这段文字'.repeat(30)
  const stopClick = mount('turn-2', full)
  button.dispatch('click', {})
  button.dispatch('click', {})
  assert.deepEqual(submissions, [[full, 'queue', 'click']])
  assert.deepEqual(clearedCalls, [['t1', 'turn-1']])
  stopClick()
  // 原生发送失败只会解除锁定，完整草稿应可继续编辑。
  inputState.set({ ...inputState.getSnapshot(), phase: 'plain' })
  assert.equal(inputState.getSnapshot().draft, full)
  input.actions.setDraft('')
  assert.deepEqual(visible(), { text: full, turnId: 'turn-2' })

  const stopStale = mount('turn-3', '已失效')
  input.submit('queue', 'enter')
  predictionStore.set(null)
  await Promise.resolve()
  stopStale()
  assert.equal(submissions.length, 1)
  const stopEnter = mount('turn-4', '键盘发送')
  input.submit('queue', 'enter')
  assert.equal(submissions.length, 1)
  await Promise.resolve()
  stopEnter()
  assert.deepEqual(submissions[1], ['键盘发送', 'queue', 'enter'])
  assert.deepEqual(clearedCalls, [['t1', 'turn-1']])

  // 编辑器可先于新轮次回显清空，此时不能再次发送旧预测。
  const session = sessionStore.getSnapshot()
  sessionStore.set({ ...session, pendingSubmissions: [{ requestId: 'sending' }] })
  inputState.set(baseContext().inputState)
  assert.equal(visible(), undefined)
  assert.deepEqual(clearedCalls, [['t1', 'turn-1']])
  sessionStore.set({ ...session, running: true, live: { ...session.live, activeTurnId: 'turn-5', lastTurnId: 'turn-5' } })
  assert.deepEqual(clearedCalls, [['t1', 'turn-1'], ['t1', 'turn-4']])
  sessionStore.set({ ...session, live: { ...session.live, lastTurnId: 'turn-5' } })
  assert.equal(visible(), undefined)

  for (const stop of [...bindingCleanups, ...cleanups]) stop()
})
