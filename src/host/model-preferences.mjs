import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createDefaultPreference } from './default-preference.mjs'
import { canonicalThreadId } from './thread-runtime.mjs'
import { modelSelectionOf } from '../shared/model-selection.js'

/** 显示时将原生设置与 Profile 分开传输。偏好读取失败不阻塞历史浏览。 */
export async function readThreadModels(thread, models) {
  return { selection: modelSelectionOf(thread), modelDefault: await models?.get(thread).catch(() => null) }
}

/** Host 和线程任务工具分别运行。每个线程独立写手选标记，避免并发改写整个 Profile 的会话清单。 */
export function createModelPreferences(directory) {
  const defaults = createDefaultPreference(directory && join(directory, 'web-model-default.json'), 'selection')
  const manual = new Set()
  const observers = new Set()

  function marker(id) {
    const key = createHash('sha256').update(id).digest('hex')
    return createDefaultPreference(join(directory, 'manual-models', key + '.json'), 'manual')
  }

  async function isManual(threadId) {
    const id = canonicalThreadId(threadId)
    return directory ? Boolean(await marker(id).get()) : manual.has(id)
  }

  async function get(thread) {
    const selection = await defaults.get()
    if (!thread || !selection) return selection
    // 已有线程不能切换提供商。手选标记只决定是否跟随，当前组合始终由 Codex 保存。
    if (thread.canAcceptDirectInput === false || (selection.provider && selection.provider !== thread.modelProvider)) return null
    return await isManual(thread.id) ? null : selection
  }

  function notify(id, confirmed) {
    for (const observer of observers) {
      if (!id || observer.id === id) observer.refresh(confirmed)
    }
  }

  return {
    directory, get, isManual,
    async update(change) {
      const selection = await defaults.update(change)
      notify()
      return selection
    },
    async remember(threadId, confirmed) {
      const id = canonicalThreadId(threadId)
      if (directory) await marker(id).set(true)
      else manual.add(id)
      notify(id, confirmed)
    },
    watch(thread, send, signal) {
      let revision = 0
      if (signal.aborted) return
      const observer = { id: canonicalThreadId(thread.id), refresh(confirmed) {
        const current = ++revision
        // 网页旁路连接收不到所有运行时设置通知，手选回执需同时更新其他标签页。
        if (confirmed) return send({ type: 'model-selection', modelDefault: null, selection: confirmed })
        void get(thread).then(selection => {
          if (!signal.aborted && revision === current) send({ type: 'model-default', selection })
        }).catch(() => {})
      } }
      observers.add(observer)
      signal.addEventListener('abort', () => observers.delete(observer), { once: true })
    },
  }
}

/** 创建与恢复都保留线程级工具。仅新建和分叉允许指定提供商。 */
export function threadModelOptions(selection, taskConfig, resuming) {
  const config = { ...taskConfig }
  if (selection?.reasoningEffort) config.model_reasoning_effort = selection.reasoningEffort
  // thread/resume 只传强度也会让 Codex 跳过整组已存设置，必须显式带回原模型。
  const model = selection?.model ?? (selection?.reasoningEffort && resuming?.model)
  return {
    ...(model && { model }),
    ...(!resuming && selection?.provider && { modelProvider: selection.provider }),
    ...(Object.keys(config).length && { config }),
  }
}
