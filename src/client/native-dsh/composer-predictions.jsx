import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import cssRow from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.module.css'
import { Button, ShortcutKeys, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { useId, useState } from 'react'
import { defaultPredictionSettings, normalizePredictionEntry, predictionSettingsEndpoint } from '../../shared/composer-predictions.js'
import { clearComposerPrediction, readComposerPrediction, writeCodexCapability } from '../api.js'
import { codexSettingsItem, createCodexPreference } from './codex-settings.jsx'
import {
  bindPredictionKeyboard, canDisplayPrediction, createSessionPredictionTracker, isInputStateEmpty,
  isMobilePredictionDevice,
} from './composer-predictions-state.js'
import css from './composer-predictions.module.css'

const placeholderSlot = 'conversation.input.placeholder'
const locale = 'codex.composer-predictions'
const labels = {
  zh: {
    title: '输入预测',
    description: '一轮对话结束后自动在空输入框建议下一条消息，桌面端按 Tab、移动端按 Space 接受。按 OpenAI 当前服务端策略处理，不保证长期免计额度。',
    loading: '正在读取…',
    retry: '重试',
    loadFailed: '无法读取输入预测设置。',
    writeFailed: '无法应用此项设置。请重试。',
  },
  en: {
    title: 'Composer predictions',
    description: 'Suggest your next message in the empty input box after a reply completes. Press Tab on desktop or Space on mobile to accept. Billing follows OpenAI’s current server policy and long-term exemption is not guaranteed.',
    loading: 'Loading…',
    retry: 'Retry',
    loadFailed: 'Could not load composer prediction settings.',
    writeFailed: 'Could not apply this setting. Try again.',
  },
}

function PredictionSetting({ usePreference, load, save, t }) {
  const id = useId()
  const { value, error: loadError, saving } = usePreference(state => state)
  const [writeError, setWriteError] = useState(false)
  const enabled = value?.enabled ?? defaultPredictionSettings.enabled
  const description = t(writeError ? 'writeFailed' : 'description')

  async function toggle(next) {
    setWriteError(false)
    try {
      await save(() => writeCodexCapability(predictionSettingsEndpoint, { enabled: next }))
    } catch {
      setWriteError(true)
    }
  }

  return <div className={cssRow.row}>
    <div className={cssRow.rowText}>
      <div className={cssRow.title}>{t('title')}</div>
      <div className={cssRow.desc} id={id} role={writeError ? 'alert' : undefined}>{description}</div>
      {loadError && !value && <div className={cssRow.desc} role="alert">{t('loadFailed')}</div>}
    </div>
    {value ? <Switch checked={enabled} label={t('title')} describedBy={id} disabled={saving}
      onChange={next => void toggle(next)} />
      : loadError ? <Button size="sm" variant="outline" onClick={() => void load()}>{t('retry')}</Button>
        : <span className={cssRow.desc} role="status">{t('loading')}</span>}
  </div>
}

function PredictionPlaceholder({ matched, mobile }) {
  if (!matched?.text) return null
  return <span className={css.prediction}>
    <span className={css.text}>{matched.text}</span>
    <ShortcutKeys keys={[mobile ? 'Space' : 'Tab']} variant="plain" />
  </span>
}

/** 装配「Codex on DSH」输入预测开关、实时轮次触发器、空输入占位提示与按键接受。 */
export function installComposerPredictions(ctx, ownerSignal, ownsSession = () => true, nativeThreadId = id => id) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const preference = createCodexPreference(predictionSettingsEndpoint, ownerSignal)
  void preference.load()

  const predictions = createSnapshotStore(new Map())
  const memoryCache = new Map()
  const setSessionPrediction = (sessionId, next) => {
    const current = predictions.getSnapshot()
    const previous = current.get(sessionId) ?? null
    if (previous?.text === next?.text && previous?.turnId === next?.turnId) return
    const updated = new Map(current)
    if (next) updated.set(sessionId, next)
    else updated.delete(sessionId)
    predictions.set(updated)
  }
  const isEnabled = () => preference.store.getSnapshot().value?.enabled ?? defaultPredictionSettings.enabled

  ctx.slots.inject(codexSettingsItem, () => ctx.slots.register({
    name: codexSettingsItem,
    id: 'codex-composer-predictions',
    order: -17,
    locale,
    inject: () => ({
      hooks: { preference: preference.store },
      load: preference.load,
      save: preference.save,
    }),
  }, PredictionSetting))

  ctx.inject(['conversation', 'sessions', 'uiSession'], scope => {
    const { conversation } = scope
    const installed = new WeakSet()

    // chain 插槽只在有有效预测时登记，避免无预测时遮挡 DSH 原生 placeholderText 回退。
    scope.slots.inject(placeholderSlot, () => {
      const registrations = new Map()
      const syncRegistrations = () => {
        const active = predictions.getSnapshot()
        for (const [sessionId, entry] of registrations) {
          const next = active.get(sessionId)
          if (!next || next.text !== entry.prediction.text || next.turnId !== entry.prediction.turnId) {
            entry.dispose()
            registrations.delete(sessionId)
          }
        }
        for (const [sessionId, prediction] of active) {
          if (registrations.has(sessionId) || !ownsSession(sessionId)) continue
          const mobile = isMobilePredictionDevice()
          const dispose = scope.slots.register({
            name: placeholderSlot,
            id: `codex-composer-predictions:${sessionId}`,
            priority: -10,
            select: ({ sessionId: target }) => target === sessionId ? prediction : null,
            inject: () => ({ mobile }),
          }, PredictionPlaceholder)
          registrations.set(sessionId, { prediction, dispose })
        }
      }
      syncRegistrations()
      const unsubscribe = predictions.subscribe(syncRegistrations)
      return () => {
        unsubscribe()
        for (const entry of registrations.values()) entry.dispose()
        registrations.clear()
      }
    })

    scope.uiSession.provide({
      resolve(binding) {
        if (!ownsSession(binding.sessionId) || installed.has(binding)) return {}
        installed.add(binding)
        binding.ctx.effect(() => {
          const { sessionId, session } = binding
          const threadId = nativeThreadId(sessionId)
          if (!threadId) return
          const input = conversation.input.for(binding.ctx)
          const plan = session.projections?.faceOf('plan')
          const inbox = session.projections?.faceOf('inbox')
          const approvals = session.projections?.faceOf('codexApprovals')
          const questions = session.projections?.faceOf('codexQuestions')
          const mcpRequests = session.projections?.faceOf('codexMcpRequests')
          const modelSelection = session.projections?.faceOf('modelSelection')
          const codexPrediction = session.projections?.faceOf('codexPrediction')
          const goalDraft = session.goalDraft

          const readContext = () => ({
            enabled: isEnabled(),
            sessionState: session.getSnapshot(),
            planActive: Boolean(plan?.getSnapshot()?.active),
            queuedCount: inbox?.getSnapshot()?.['next-turn']?.length ?? 0,
            pendingInteractions: (approvals?.getSnapshot()?.length ?? 0)
              + (questions?.getSnapshot()?.length ?? 0)
              + (mcpRequests?.getSnapshot()?.length ?? 0),
            modelSelection: modelSelection?.getSnapshot()?.next ?? null,
            inputState: input?.state?.getSnapshot(),
            goalActive: Boolean(goalDraft?.getSnapshot()),
            readLatest: readContext,
          })

          const cacheAbort = new AbortController()
          const tracker = createSessionPredictionTracker({
            onChange: next => setSessionPrediction(sessionId, next),
            initialCached: memoryCache.get(threadId) ?? null,
            onCacheChange: (next, clearedTurnId) => {
              if (next) {
                memoryCache.set(threadId, next)
              } else {
                memoryCache.delete(threadId)
                if (clearedTurnId) {
                  void clearComposerPrediction(threadId, clearedTurnId, ownerSignal).catch(() => {})
                }
              }
            },
            canDisplay: canDisplayPrediction,
          })

          const syncPrediction = () => {
            const incoming = codexPrediction?.getSnapshot()
            if (incoming !== undefined) tracker.setPrediction(incoming)
          }
          if (!memoryCache.has(threadId) && codexPrediction?.getSnapshot() === undefined) {
            void readComposerPrediction(threadId, AbortSignal.any([cacheAbort.signal, ownerSignal]))
              .then(result => {
                if (cacheAbort.signal.aborted) return
                const entry = normalizePredictionEntry(result?.prediction)
                if (entry) tracker.hydrateCached(entry)
              })
              .catch(() => {})
          }

          const sync = () => tracker.evaluate(readContext())
          const unsubscribers = [
            preference.store.subscribe(sync),
            session.subscribe(sync),
            plan?.subscribe(sync),
            inbox?.subscribe(sync),
            approvals?.subscribe(sync),
            questions?.subscribe(sync),
            mcpRequests?.subscribe(sync),
            modelSelection?.subscribe(sync),
            codexPrediction?.subscribe(syncPrediction),
            goalDraft?.subscribe(sync),
            input?.state?.subscribe(sync),
          ].filter(Boolean)

          const unbindKeys = bindPredictionKeyboard({
            editor: input?.editor,
            getPrediction: () => tracker.getActive(),
            isInputEmpty: () => isInputStateEmpty(input?.state?.getSnapshot()),
            accept: text => {
              tracker.dismiss()
              input?.actions?.setDraft(text)
              input?.focus?.()
            },
            dismiss: () => tracker.dismiss(),
          })

          sync()
          syncPrediction()
          return () => {
            cacheAbort.abort()
            unbindKeys()
            for (const stop of unsubscribers) stop()
            tracker.dispose()
          }
        })
        return {}
      },
    })
  })
}
