import { PreferenceRow } from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.tsx'
import css from '@deepseek-ai/dsh-client-ui-chat/src/client/settings/PreferenceRow.module.css'
import { Button, IconCheckOutlineRegular, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useId, useState } from 'react'
import { configuredModelGroup } from '../../shared/model-selection.js'
import { defaultTitleEffort, defaultTitleModel } from '../../shared/thread-title-settings.js'
import { writeCodexCapability } from '../api.js'
import { codexTitleSettings, createCodexPreference } from './codex-settings.jsx'

const locale = 'codex.thread-title-settings'
const endpoint = 'title-settings'
const defaultOption = 'default'
const defaultEffortOption = 'effort-default'
const titleSwitches = ['useDshTitleService', 'follow', 'showHistory', 'restoreOnFork', 'restoreManualOnFork']
const labels = {
  zh: {
    model: '拟标题模型', default: '{model}（默认）', unavailable: '{model}（不可用）',
    dshDefault: '跟随 DSH 默认模型', dshModel: '{model} · {provider}',
    useDshTitleService: '使用 DSH 原生拟标题服务',
    useDshTitleServiceHelp: '用当前 DSH Profile 的模型和认证拟标题。思考强度由 DSH 选择。',
    modelHelp: '首次拟标题和后续更新会把少量用户发言交给所选提供商。模型不可用时保留原标题或正文预览。',
    modelMenu: '模型', effort: '思考强度', effortDefault: '默认（{effort}）',
    costHelp: '即使标题没有变化，拟标题也可能增加订阅用量或 API 费用。',
    follow: '随会话更新标题',
    followHelp: '每累计两轮含网页发言的对话后检查任务是否变化。新增正文很短时跳过请求，手动起的标题会保留。',
    showHistory: '在会话历史中显示标题更新',
    showHistoryHelp: '在触发轮次下显示额外的拟标题请求和结果。待确认表示请求或结果尚未核实，Token 用量以模型服务计量为准。关闭时仍记录。',
    restoreOnFork: '分叉或删除对话时恢复当时的标题',
    restoreOnForkHelp: '从旧回复分叉时用所选轮次的标题。删除本轮及后续对话时用上一轮的标题。当时未命名或无法核对时，保留 Codex 的标题。',
    restoreManualOnFork: '分叉或删除对话时也回滚手动改名',
    restoreManualOnForkHelp: '如果手动改名所在的轮次未保留，恢复改名前的标题。仅适用于在 DSH 中改的标题。',
    loading: '正在读取…', retry: '重试', catalogError: '无法读取可用模型。',
  },
  en: {
    model: 'Title generation model', default: '{model} (default)', unavailable: '{model} (unavailable)',
    dshDefault: 'Use the DSH default model', dshModel: '{model} · {provider}',
    useDshTitleService: 'Use the DSH title service',
    useDshTitleServiceHelp: 'Generate titles with the current DSH Profile’s models and credentials. DSH selects the reasoning effort.',
    modelHelp: 'Initial titles and updates send a small amount of user text to the selected provider. If the model is unavailable, the title or message preview stays as is.',
    modelMenu: 'Model', effort: 'Reasoning effort', effortDefault: 'Default ({effort})',
    costHelp: 'Requests may use additional plan allowance or incur API costs even when the title stays the same.',
    follow: 'Update titles as the conversation evolves',
    followHelp: 'Check for a task change every two turns with web messages. Skip requests when the new text is very short. Keep manually set titles.',
    showHistory: 'Show title updates in conversation history',
    showHistoryHelp: 'Display extra title requests and their results below the triggering turn. Pending means the request or result has not been verified. Token usage is measured by the model provider. Requests are recorded when this is off.',
    restoreOnFork: 'Restore the title when forking or deleting turns',
    restoreOnForkHelp: 'Use the title at the selected reply for a fork, or at the last remaining turn after deletion. Keep the Codex title if the earlier title was empty or cannot be verified.',
    restoreManualOnFork: 'Also roll back manual renames when forking or deleting turns',
    restoreManualOnForkHelp: 'Undo manual renames made in DSH on turns that are no longer included.',
    loading: 'Loading…', retry: 'Retry', catalogError: 'Could not load available models.',
  },
}

const optionId = selection => selection ? JSON.stringify([selection.provider, selection.model]) : defaultOption

function ThreadTitleSettings({ t, useTitleSettings, useModelCatalog, useDshTitleCatalog, load, loadModelCatalog, loadDshTitleCatalog, save }) {
  const id = useId()
  const { value: settings, error: loadError } = useTitleSettings(state => state)
  const { value: catalog, error: catalogError } = useModelCatalog(state => state)
  const { value: dshCatalog, error: dshCatalogError } = useDshTitleCatalog(state => state)
  const useDsh = settings?.useDshTitleService === true
  const [saveError, setSaveError] = useState('')
  const [pending, setPending] = useState({})
  useEffect(() => { if (useDsh) void loadDshTitleCatalog() }, [useDsh, loadDshTitleCatalog])

  async function apply(field, value) {
    if (!settings || pending[field]) return
    setPending(previous => ({ ...previous, [field]: true }))
    setSaveError('')
    try {
      await save({ [field]: value })
    } catch (error) {
      setSaveError(error.message)
    } finally {
      setPending(previous => ({ ...previous, [field]: false }))
    }
  }

  const group = configuredModelGroup(catalog)
  const models = useDsh ? (dshCatalog?.groups ?? []).flatMap(provider => provider.models.map(model => ({
    provider: provider.id, model: model.id, label: t('dshModel', { provider: provider.name, model: model.name }),
  }))) : group?.models.map(model => ({ provider: group.id, model: model.id, label: model.name || model.id })) ?? []
  const modelOptions = new Map(models.map(model => [optionId(model), model]))
  const selection = useDsh ? settings.dshSelection : settings?.selection
  const explicitModel = selection?.model ? { provider: selection.provider, model: selection.model } : null
  const activeModel = explicitModel ?? (useDsh ? dshCatalog?.default : defaultTitleModel)
  const value = optionId(explicitModel)
  const activeCatalog = useDsh ? dshCatalog : catalog
  const catalogFailed = useDsh ? dshCatalogError || dshCatalog?.failures?.length : catalogError
  const selectedProvider = activeCatalog?.groups.find(candidate => candidate.id === activeModel?.provider)
  const selectedModel = selectedProvider?.models.find(model => model.id === activeModel?.model)
  const dshDefault = dshCatalog?.default
  const dshDefaultLabel = modelOptions.get(optionId(dshDefault))?.label ?? dshDefault?.model
  const defaultLabel = useDsh
    ? (dshDefaultLabel ? t('default', { model: dshDefaultLabel }) : t('dshDefault'))
    : t('default', { model: defaultTitleModel.name })
  const label = value === defaultOption ? defaultLabel : modelOptions.get(value)?.label
    ?? (selectedModel ? `${selectedProvider.name} · ${selectedModel.name || activeModel.model}`
      : activeCatalog ? t('unavailable', { model: activeModel.model }) : activeModel.model)
  const efforts = selectedModel?.reasoning?.efforts ?? []
  const selectedEffort = efforts.find(level => level.id === selection?.reasoningEffort)
  const defaultEffort = !useDsh && defaultTitleEffort(activeModel, selectedModel?.reasoning)
  const effortLabel = selectedEffort?.name ?? (catalog ? defaultEffort : selection?.reasoningEffort)
  const effortOptions = defaultEffort ? [
    { id: defaultEffortOption, label: t('effortDefault', { effort: defaultEffort }) },
    ...efforts.map(level => ({ id: `effort:${level.id}`, label: level.name, effort: level.id })),
  ] : []
  const modelChoices = [{ id: defaultOption, label: defaultLabel }, ...models.map(model => ({ id: optionId(model), label: model.label }))]
  const options = [{ id: 'model', label: `${t('modelMenu')} · ${label}`,
    submenu: modelChoices.map(option => ({ ...option,
      icon: option.id === value ? <IconCheckOutlineRegular size={14} /> : undefined,
    })),
  }]
  if (effortOptions.length) options.push({
    id: 'effort', label: `${t('effort')} · ${effortLabel}`,
    submenu: effortOptions.map(option => ({ ...option,
      icon: option.effort === selectedEffort?.id ? <IconCheckOutlineRegular size={14} /> : undefined,
    })),
  })
  const loadingOptions = settings && !activeCatalog && !catalogFailed ? [{ id: 'loading', label: t('loading'), disabled: true }] : []
  const modelField = useDsh ? 'dshSelection' : 'selection'

  function select(next) {
    if (!activeCatalog || next === value) return
    if (next === defaultOption) {
      void apply(modelField, null)
      return
    }
    const model = modelOptions.get(next)
    if (model) {
      void apply(modelField, { provider: model.provider, model: model.model })
      return
    }
    const option = effortOptions.find(choice => choice.id === next)
    if (option && option.effort !== selection?.reasoningEffort) {
      void apply('selection', option.effort === undefined ? explicitModel : { ...explicitModel, reasoningEffort: option.effort })
    }
  }

  return <>
    <PreferenceRow title={t('model')} description={<>{t('modelHelp')}<br />{t('costHelp')}</>}
      value={value} selectedLabel={settings ? (effortLabel ? `${label} · ${effortLabel}` : label) : t('loading')}
      options={settings && activeCatalog && !pending[modelField] ? options : loadingOptions} onSelect={select} />
    {titleSwitches.map(field => <div className={css.row} key={field}>
      <div className={css.rowText}>
        <div className={css.title}>{t(field)}</div>
        <div id={`${id}-${field}`} className={css.desc}>{t(`${field}Help`)}</div>
      </div>
      <Switch checked={settings?.[field] ?? false} label={t(field)} describedBy={`${id}-${field}`}
        disabled={!settings || pending[field] || (field === 'restoreManualOnFork' && !settings.restoreOnFork)}
        onChange={value => void apply(field, value)} />
    </div>)}
    {(loadError || catalogFailed || saveError) ? <div role="alert" className={css.desc}>
      {saveError || loadError || t('catalogError')}
      {(loadError || catalogFailed) ? <Button size="sm" variant="outline"
        onClick={() => {
          if (loadError) void load()
          if (catalogFailed) void (useDsh ? loadDshTitleCatalog() : loadModelCatalog())
        }}>{t('retry')}</Button> : null}
    </div> : null}
  </>
}

/** 注册独立的拟标题模型与更新开关，页面间通过同源通知重新读取 Host 偏好。 */
export function installThreadTitleSettings(ctx, ownerSignal, modelCatalog, loadModelCatalog) {
  const preference = createCodexPreference(endpoint, ownerSignal)
  const dshCatalog = createCodexPreference('title-models', ownerSignal)
  const refreshDshCatalog = () => {
    if (preference.store.getSnapshot().value?.useDshTitleService) void dshCatalog.load()
  }
  const channel = new BroadcastChannel(locale)
  channel.addEventListener('message', () => void preference.load())
  ctx.on('connection/reset', () => { void preference.load(); refreshDshCatalog() })
  const remote = ctx.get('remote')
  for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated',
    'credentials/record-updated', 'credentials/reference-updated']) remote?.$on(event, refreshDshCatalog)
  void preference.load()
  ctx.effect(() => () => channel.close())
  ctx.effect(() => ctx.locale.register(locale, labels))
  ctx.slots.inject(codexTitleSettings, () => ctx.slots.register({
    name: codexTitleSettings, locale,
    inject: () => ({
      hooks: { titleSettings: preference.store, modelCatalog, dshTitleCatalog: dshCatalog.store },
      load: preference.load, loadModelCatalog, loadDshTitleCatalog: dshCatalog.load,
      async save(patch) {
        if (await preference.save(() => writeCodexCapability(endpoint, patch, ownerSignal))) channel.postMessage(null)
      },
    }),
  }, ThreadTitleSettings))
}
