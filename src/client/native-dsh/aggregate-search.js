import { configuredModelGroup } from '../../shared/model-selection.js'
import { acpModelGroup } from '../native-acp/model-options.js'

const locale = 'harness.search'
const labels = {
  zh: { create: '用 {name} 新建会话', pick: '用 {name} 新建并选择模型', unavailable: '目标工作区或会话已不可用。' },
  en: { create: 'New session with {name}', pick: 'Start with {name} and choose model', unavailable: 'Workspace or session unavailable.' },
}

/** 仅描述可切换到的模型。选择后由搜索插件复用目标输入栏核对并提交。 */
export function sourceModels(name, groups, open) {
  return groups.flatMap(group => group.models.map(model => ({
    id: JSON.stringify([group.id, model.id]), label: model.name || model.id, workspace: true,
    detail: [name, group.name].filter(Boolean).join(' · '), terms: [name, group.id, model.id].filter(Boolean),
    async run(workspaceId) {
      const sessionId = await open(workspaceId)
      return { sessionId, model: model.id, provider: group.id ?? sessionId }
    },
  })))
}

/** 只在全局搜索已安装的聚合入口提供来源信息。每个来源独立加载，慢来源不占用其他来源。 */
export function installAggregateSearch(ctx, combined, picker, codexModels) {
  ctx.effect(() => ctx.locale.register(locale, labels))
  const t = ctx.locale.bind(locale)
  const names = new Map(picker.choices.map(source => [source.id, source.id === 'dsh' ? 'DeepSeek' : source.name]))
  const owner = id => combined.sessionIdentity(id).sourceId
  ctx.inject(['searchEverywhere', 'uiWorkspace', 'remoteAccess', 'remote.models'], scope => {
    const { searchEverywhere, uiWorkspace, remoteAccess } = scope
    scope.effect(() => searchEverywhere.register({
      id: 'harness.directory',
      directory: {
        sessionSource: id => names.get(owner(id)),
        workspaceSources: id => [...new Set(combined.workspaceTargets(id).map(member => names.get(member.sourceId)).filter(Boolean))],
      },
    }))
    const allowed = workspaceId => combined.workspaceTargets(workspaceId).length > 0
      && remoteAccess.source('workspace', workspaceId, 'session/create').getSnapshot()
    for (const source of picker.choices) {
      const { id } = source
      const name = names.get(id)
      const open = async workspaceId => {
        if (!allowed(workspaceId)) throw new Error(t('unavailable'))
        return picker.openDraft(uiWorkspace, id, workspaceId)
      }
      scope.effect(() => searchEverywhere.register({
        id: 'harness.source.' + id,
        actions({ workspaceId }) {
          if (workspaceId && !allowed(workspaceId)) return []
          return [{ id: 'new', label: t('create', { name }), workspace: true, terms: [name, source.name, '新建', 'new chat'],
            run(target) {
              if (allowed(target)) picker.start(uiWorkspace, id, target)
            } }]
        },
        subscribe: source.kind === 'acp' ? refresh => {
          const stopAgent = source.capabilities.subscribe(refresh)
          const stopModels = source.modelOptions.subscribe(refresh)
          return () => { stopAgent(); stopModels() }
        } : undefined,
        async models({ sessionId, workspaceId }) {
          // 当前来源继续以会话模型菜单为准，保留只读、权限和推理强度处理。
          if ((sessionId && owner(sessionId) === id) || (workspaceId && !allowed(workspaceId))) return []
          if (source.kind === 'acp') {
            const group = acpModelGroup(source.modelOptions.getSnapshot())
              ?? acpModelGroup(source.capabilities.getSnapshot()?.models ?? [])
            if (!group) return [{ id: 'choose', label: t('pick', { name }), workspace: true, terms: [name, 'model', '模型'],
              run: async target => ({ sessionId: await open(target) }) }]
            // ACP 模型供应商为新会话自己的展示 ID，不使用 Agent ID 提交。
            return sourceModels(name, [group], open)
          }
          const result = id === 'codex' ? await codexModels() : await scope.get('remote.models').catalog()
          if (!result.ok) throw new Error(result.error.message)
          const groups = id === 'codex' ? [configuredModelGroup(result.value)].filter(Boolean) : result.value.groups
          return sourceModels(name, groups, open)
        },
      }))
    }
  })
}
