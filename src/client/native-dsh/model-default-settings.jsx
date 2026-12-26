import { PreferenceRow } from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.tsx'
import { useState } from 'react'
import { configuredModelGroup, selectedModelOption, serviceTierForModel } from '../../shared/model-selection.js'
import { modelDefaultChanged, writeModelDefault } from '../api.js'
import { codexSettingsItem, createCodexPreference } from './codex-settings.jsx'

const locale = 'codex.model-default'
const followCodex = 'follow-codex'
const retry = 'retry'
const labels = {
  zh: {
    model: '默认模型', modelDescription: '适用于此 Profile 中未手动选择模型或思考强度的 Codex 会话，包括已有会话和新分支。',
    effort: '默认思考强度', effortDescription: '可用档位由默认模型决定。手动调整任一项后，该会话保留整组设置。',
    speed: '默认速度', standard: '标准', speedDescription: '适用于未手动选择速度的会话。加速会增加用量。',
    noSpeed: '当前模型未提供加速选项。',
    follow: '跟随 Codex', following: '跟随 Codex · {value}', loading: '正在读取…',
    retry: '重试', unavailable: '当前模型未提供思考强度选项。',
  },
  en: {
    model: 'Default model', modelDescription: 'Applies to Codex sessions without a manual choice in this profile, including existing sessions and new forks.',
    effort: 'Default reasoning effort', effortDescription: 'Available levels depend on the default model. Choosing either setting in a session keeps both for that session.',
    speed: 'Default speed', standard: 'Standard', speedDescription: 'Applies to sessions without a manual speed selection. Faster speeds use more of your allowance.',
    noSpeed: 'This model does not offer faster speeds.',
    follow: 'Follow Codex', following: 'Follow Codex · {value}', loading: 'Loading…',
    retry: 'Retry', unavailable: 'The current model does not advertise reasoning effort levels.',
  },
}

function ModelDefaultSettings({ t, useModelDefault, useModelCatalog, load, loadModelCatalog, save }) {
  const { value: settings, error: loadError, saving } = useModelDefault(state => state)
  const { value: catalog, error: catalogError } = useModelCatalog(state => state)
  const [writeError, setWriteError] = useState('')

  const saved = settings?.selection
  const native = catalog?.default
  const provider = configuredModelGroup(catalog)
  const models = provider?.models ?? []
  const nativeModel = selectedModelOption(catalog, native)
  const selectedModel = saved?.model ? selectedModelOption(catalog, saved) : nativeModel
  const modelValue = !saved?.model ? followCodex
    : saved.provider === provider?.id ? `model:${saved.model}` : `saved:${saved.model}`
  const modelFollowLabel = native?.model ? t('following', { value: nativeModel?.name ?? native.model }) : t('follow')
  const modelLabel = saved?.model ? selectedModel?.name ?? saved.model : modelFollowLabel
  const efforts = selectedModel?.reasoning?.efforts ?? []
  const effortValue = saved?.reasoningEffort ?? followCodex
  const effortLabel = saved?.reasoningEffort ?? (native?.reasoningEffort
    ? t('following', { value: native.reasoningEffort }) : t('follow'))
  const follow = { id: followCodex, label: t('follow') }
  const modelOptions = [{ id: followCodex, label: modelFollowLabel }, ...models.map(model => ({ id: `model:${model.id}`, label: model.name }))]
  const effortOptions = [...(!saved?.model ? [follow] : []), ...efforts.map(effort => ({ id: effort.id, label: effort.name }))]
  const tiers = selectedModel?.serviceTiers ?? []
  const speedValue = saved?.serviceTier ?? followCodex
  const speedOptions = [follow, { id: 'default', label: t('standard') }, ...tiers.map(tier => ({ id: tier.id, label: tier.name }))]
  const speedLabel = speedOptions.find(item => item.id === speedValue)?.label ?? speedValue
  const canSelect = settings && catalog && !saving
  const retryOptions = loadError || catalogError ? [{ id: retry, label: t('retry') }] : []
  const loadingOptions = settings && !catalog && !catalogError ? [{ id: 'loading', label: t('loading'), disabled: true }] : []

  async function apply(selection, serviceTier = saved?.serviceTier) {
    setWriteError('')
    try {
      const target = selection?.model ? selectedModelOption(catalog, selection) : nativeModel
      await save(serviceTier ? { ...selection, serviceTier: serviceTierForModel(target, serviceTier) } : selection)
    } catch (error) {
      setWriteError(error.message)
    }
  }

  function selectModel(id) {
    if (id === retry) {
      if (loadError) void load()
      if (catalogError) void loadModelCatalog()
      return
    }
    if (!canSelect || id === modelValue) return
    if (id === followCodex) {
      const reasoningEffort = saved?.reasoningEffort
      const nativeEfforts = nativeModel?.reasoning?.efforts
      void apply(nativeEfforts?.some(level => level.id === reasoningEffort) ? { reasoningEffort } : null)
    } else {
      const model = models.find(option => `model:${option.id}` === id)
      if (model) void apply({ provider: provider.id, model: model.id })
    }
  }

  function selectEffort(id) {
    if (!canSelect || id === effortValue) return
    if (id === followCodex) void apply(null)
    else void apply({ ...(saved?.model && { provider: saved.provider, model: saved.model }), reasoningEffort: id })
  }

  function selectSpeed(id) {
    if (!canSelect || id === speedValue) return
    const { serviceTier, ...model } = saved ?? {}
    void apply(Object.keys(model).length ? model : null, id === followCodex ? null : id)
  }

  return <>
    <PreferenceRow title={t('model')} description={writeError || loadError || catalogError || t('modelDescription')}
      value={modelValue} selectedLabel={settings ? modelLabel : t(loadError ? 'retry' : 'loading')}
      options={canSelect ? [...modelOptions, ...retryOptions] : [...retryOptions, ...loadingOptions]} onSelect={selectModel} />
    <PreferenceRow title={t('effort')} description={settings && catalog && !efforts.length ? t('unavailable') : t('effortDescription')}
      value={effortValue} selectedLabel={settings ? effortLabel : t('loading')}
      options={canSelect ? effortOptions : loadingOptions} onSelect={selectEffort} />
    <PreferenceRow title={t('speed')} description={settings && catalog && !tiers.length ? t('noSpeed') : t('speedDescription')}
      value={speedValue} selectedLabel={settings ? speedLabel : t('loading')}
      options={canSelect ? speedOptions : loadingOptions} onSelect={selectSpeed} />
  </>
}

/** 通知同源标签页重读 Host 中保存的 Profile 默认值。 */
export function installModelDefaultSettings(ctx, signal, modelCatalog, loadModelCatalog) {
  const preference = createCodexPreference('model-default', signal)
  const channel = new BroadcastChannel(modelDefaultChanged)
  const refresh = () => window.dispatchEvent(new Event(modelDefaultChanged))
  channel.addEventListener('message', () => {
    void preference.load()
    refresh()
  })
  ctx.on('connection/reset', () => void preference.load())
  void preference.load()
  const controls = {
    hooks: { modelDefault: preference.store, modelCatalog },
    load: preference.load,
    loadModelCatalog,
    async save(selection) {
      if (await preference.save(() => writeModelDefault(selection, signal))) {
        refresh()
        channel.postMessage(null)
      }
    },
  }
  ctx.effect(() => () => channel.close())
  ctx.effect(() => ctx.locale.register(locale, labels))
  ctx.slots.inject(codexSettingsItem, () => ctx.slots.register({
    name: codexSettingsItem, id: 'codex-model-default', order: -19, locale, inject: () => controls,
  }, ModelDefaultSettings))
}
