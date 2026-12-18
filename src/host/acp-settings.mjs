import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readAcpAgents } from './acp-configuration.mjs'

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value >= 0
}

async function readSettings(path) {
  const source = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (source === undefined) return
  // 已保存的列表是权威数据；文件损坏时不能恢复可能已停用的旧启动配置。
  try {
    const saved = JSON.parse(source)
    if (isRevision(saved?.revision) && Array.isArray(saved?.agents)) return saved
  } catch {
    // JSON 解析错误可能包含原始内容，不把环境变量值写进日志。
  }
  throw new Error('ACP Agent 设置文件格式无效。')
}

function patchAgent(id, previous, patch) {
  const {
    name = previous?.name, command = previous?.command, args = previous?.args, connection = previous?.connection,
    enabled = previous?.enabled ?? true, env = {}, mcpServers = previous?.mcpServers,
  } = patch
  if (!isObject(env)) return
  // 未提交的环境变量由 Host 保留，编辑器用 null 显式请求删除。
  const variables = new Map(Object.entries(previous?.env ?? {}))
  for (const [key, value] of Object.entries(env)) {
    if (value === null) variables.delete(key)
    else variables.set(key, value)
  }
  return readAcpAgents([{ id, name, command, args, connection, env: Object.fromEntries(variables), enabled, mcpServers }], () => {})[0]
}

/** 打开当前 Profile 的 ACP 启动设置，成功持久化后才向运行时发布新配置。 */
export async function openAcpSettings(profile, legacyAgents = [], warn = () => {}) {
  const path = join(profile.dir, 'dsh-codex', 'acp-settings.json')
  const normalize = saved => ({
    revision: saved?.revision ?? 0,
    agents: readAcpAgents(saved?.agents ?? legacyAgents, warn).map(agent => ({ enabled: true, ...agent })),
  })
  let current = normalize(await readSettings(path))
  const listeners = new Set()
  let writes = Promise.resolve()

  function publicSnapshot() {
    // MCP 的 URL、参数、环境和请求头都可能含凭据。只返回名称，未提交新列表时完整保留原值。
    const agents = current.agents.map(({ id, name, command, args, connection, env, enabled, mcpServers }) => ({
      id, name, command, args, connection, envKeys: Object.keys(env), enabled,
      ...(mcpServers && { mcpServerNames: mcpServers.map(server => server.name) }),
    }))
    return { revision: current.revision, agents }
  }

  async function update(input) {
    const { revision, action, id } = input
    if (revision !== current.revision) {
      return json({ ...publicSnapshot(), error: 'ACP Agent 设置已变更，请核对最新设置后重试。' }, 409)
    }

    const agents = [...current.agents]
    const index = action === 'add' ? -1 : agents.findIndex(agent => agent.id === id)
    if (action !== 'add' && index < 0) return json({ error: 'ACP Agent 不存在。' }, 404)
    if (action === 'remove') {
      agents.splice(index, 1)
    } else {
      const agent = patchAgent(index < 0 ? randomUUID() : id, agents[index], input)
      if (!agent) return json({ error: 'ACP Agent 启动配置无效。' }, 400)
      if (index < 0) agents.push(agent)
      else agents[index] = agent
    }

    const next = { revision: revision + 1, agents }
    try {
      // 热更新期间两个插件可能短暂共存。锁内重读磁盘版本，拒绝旧实例的迟到编辑。
      const { withFileLock, writeFileAtomic } = await import('@deepseek-ai/dsh-atomic-write')
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const conflict = await withFileLock(path, async () => {
        const saved = await readSettings(path)
        if (saved && saved.revision !== revision) return normalize(saved)
        await writeFileAtomic(path, JSON.stringify(next) + '\n', { mode: 0o600, dirMode: 0o700 })
      })
      if (conflict) {
        current = conflict
        return json({ ...publicSnapshot(), error: 'ACP Agent 设置已变更，请核对最新设置后重试。' }, 409)
      }
    } catch (error) {
      warn(`无法保存 ACP Agent 设置。${error.message}`)
      return json({ error: '无法保存 ACP Agent 设置。' }, 500)
    }
    current = next
    for (const listener of listeners) {
      try {
        await listener(agents)
      } catch {
        warn('无法向 ACP 运行时应用已保存的设置。')
      }
    }
    return json(publicSnapshot())
  }

  const route = {
    path: '/api/acp/settings',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method === 'GET') {
        await writes
        return json(publicSnapshot())
      }
      const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json') return json({ error: '只接受 JSON 请求。' }, 415)
      const input = await request.json().catch(() => null)
      if (!isObject(input) || !isRevision(input.revision) || !['add', 'update', 'remove'].includes(input.action)
        || (input.action !== 'add' && (typeof input.id !== 'string' || !input.id))) {
        return json({ error: 'ACP Agent 设置请求无效。' }, 400)
      }
      // 版本检查和保存进入同一队列，防止并发编辑覆盖同一版本。
      const write = writes.then(() => update(input))
      writes = write.catch(() => {})
      return write
    },
  }
  return {
    get revision() { return current.revision },
    get agents() { return current.agents },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    route,
  }
}
