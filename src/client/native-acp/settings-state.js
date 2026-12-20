import { acpAgentBrand } from '../../shared/acp-presets.js'
import { acpRequest } from './transport.js'

function parseList(text) {
  if (!text.trim()) return []
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 保留 argv 的每个元素，Host 启动 Agent 时不经过 Shell 拆词。 */
export function parseAcpArguments(text) {
  const value = parseList(text)
  return value?.every(item => typeof item === 'string') ? value : undefined
}

/** MCP 列表由 Host 按协议校验。编辑器只检查输入形状，空白保留原值，只有 [] 表示清空。 */
export function parseAcpMcpServers(text) {
  if (!text.trim()) return null
  const value = parseList(text)
  return value?.every(item => typeof item?.name === 'string' && item.name.trim()) ? value : undefined
}

/** 只有聚合页需要根据已装配的来源目录提示刷新。 */
export function acpSourcesChanged(activeSources, agents) {
  if (!activeSources) return false
  const enabled = agents.filter(agent => agent.enabled)
  const sources = new Map(activeSources.map(source => [source.id, source]))
  return enabled.length !== sources.size || enabled.some(({ id, name, command, connection }) => {
    const source = sources.get(id)
    const native = connection === 'agent-host'
    return source?.name !== name || (source?.connection === 'agent-host') !== native
      || (source?.connection === 'web-ui') !== (connection === 'web-ui')
      || source?.brand !== (native ? 'grok' : acpAgentBrand(command))
  })
}

/** 顺序提交设置编辑，避免同页的快速连续操作彼此耗掉版本。 */
export function createAcpSettingsRequests(signal, publish) {
  let view = null
  let error = ''
  let loading = false
  let pending = 0
  let generation = 0
  let tail = Promise.resolve()

  function changed() {
    if (!signal.aborted) publish({ view, error, loading, pending: pending > 0 })
  }

  function enqueue(operation) {
    const task = tail.then(operation)
    tail = task.catch(() => {})
    return task
  }

  function load() {
    if (loading || signal.aborted) return tail
    loading = true
    changed()
    return enqueue(async () => {
      try {
        view = await acpRequest('settings', {}, signal)
        error = ''
      } catch (failure) {
        view = null
        error = failure.message
      } finally {
        loading = false
        changed()
      }
    })
  }

  function mutate(patch) {
    if (!view || loading || signal.aborted) return Promise.resolve(false)
    const started = generation
    pending++
    changed()
    return enqueue(async () => {
      try {
        if (!view || signal.aborted || started !== generation) return false
        view = await acpRequest('settings', {}, signal, { ...patch, revision: view.revision })
        error = ''
        return !signal.aborted
      } catch (failure) {
        error = failure.message
        if (failure.code === 'acp/http-409') {
          // 其余排队的操作仍基于发生冲突的配置，不把它们重放到新版本。
          generation++
          loading = true
          changed()
          try {
            view = await acpRequest('settings', {}, signal)
          } catch {
            view = null
          } finally {
            loading = false
          }
        }
        return false
      } finally {
        pending--
        changed()
      }
    })
  }

  return { load, mutate }
}
