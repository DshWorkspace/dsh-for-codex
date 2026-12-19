import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { json, readJsonBody } from './json-route.mjs'
import { acpModeAgentId, canKeepWebPage, defaultWebPreferences, webModeFor, webModePath } from '../shared/web-mode.js'

function preferencePatch(input) {
  if (!input || typeof input !== 'object') return
  const { coexist, exclusive, defaultMode } = input
  if (typeof coexist === 'boolean') return { coexist }
  if (typeof exclusive === 'boolean') return { exclusive }
  if (defaultMode === 'dsh' || defaultMode === 'codex' || defaultMode === 'aggregate' || acpModeAgentId(defaultMode)) return { defaultMode }
}

/** 读取当前 Web profile 的入口偏好。两种入口沿用同一套 Host 服务。 */
export async function openWebModes(profile) {
  const dir = join(profile.dir, 'dsh-codex')
  const path = join(dir, 'web-mode.json')
  const stored = await readFile(path, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error
  })
  let preferences = {
    ...defaultWebPreferences,
    ...preferencePatch({ coexist: stored?.coexist }),
    ...preferencePatch({ exclusive: stored?.exclusive }),
    ...preferencePatch({ defaultMode: stored?.defaultMode }),
  }
  return {
    get preferences() { return preferences },
    async save(value) {
      await mkdir(dir, { recursive: true })
      await writeFileAtomic(path, JSON.stringify(value) + '\n', { mode: 0o600 })
      preferences = value
    },
  }
}

export function webModeStatus(state, requested, sources = {}) {
  const preferences = state?.preferences ?? { standalone: true, coexist: true, exclusive: false }
  const status = { ...preferences, ...sources }
  const defaultMode = webModeFor({ ...status, exclusive: false, coexist: false })
  return { ...status, defaultMode, available: true, mode: webModeFor(status, requested) }
}

/** 同一 profile 串行保存模式偏好，读取等待尚在进行的保存完成。 */
export function createWebModeRoute(state, getSources = () => ({})) {
  let saving
  return {
    path: webModePath,
    methods: state ? ['GET', 'POST'] : ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const requested = new URL(request.url).searchParams.get('mode')
      const status = () => webModeStatus(state, requested, getSources())
      if (request.method === 'GET') {
        await saving?.catch(() => {})
        return json(status())
      }

      const input = await readJsonBody(request)
      const patch = preferencePatch(input)
      if (!patch) return json({ error: '未知的 Web 模式设置。' }, 400)
      const targetAgent = acpModeAgentId(patch.defaultMode)
      if (targetAgent && !getSources().acpAgents?.some(agent => agent.id === targetAgent)) {
        return json({ ...status(), error: '所选 ACP Agent 已停用或移除。' }, 400)
      }
      if (saving) return json({ ...status(), error: '正在切换 Web 模式。' }, 409)
      const previous = state.preferences
      if (input.keepPage && !canKeepWebPage(previous, patch)) {
        return json({ ...status(), error: '实例模式设置已变更，请按更新后的设置操作。' }, 409)
      }
      if (previous.exclusive && patch.exclusive === undefined) {
        return json({ ...status(), error: '请先退出 Codex 独占。' }, 409)
      }

      try {
        saving = state.save({ ...previous, ...patch })
        await saving
        return json(status())
      } catch (error) {
        return json({ ...status(), error: `无法保存 Web 模式设置。${error.message}` }, 500)
      } finally {
        saving = undefined
      }
    },
  }
}
