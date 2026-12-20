import { acpAgentBrand } from '../shared/acp-presets.js'
import { readMcpServers } from './acp/mcp-servers.mjs'

const sourceId = /^[a-z0-9_-]+$/i

/** 只从 Host 的 Profile 配置读取启动参数，坏条目不影响其他会话来源。 */
export function readAcpAgents(configured, warn) {
  if (!Array.isArray(configured)) {
    warn('acpAgents 须为 Agent 配置列表。')
    return []
  }
  const ids = new Set(['dsh', 'codex'])
  return configured.flatMap((agent, index) => {
    const { id, name, command, args = [], env = {}, enabled, connection } = agent ?? {}
    const mcpServers = readMcpServers(agent?.mcpServers)
    if ((connection !== undefined && !['acp', 'agent-host', 'web-ui'].includes(connection)) || !mcpServers
      || typeof id !== 'string' || !sourceId.test(id) || ids.has(id)
      || typeof name !== 'string' || !name.trim()
      || typeof command !== 'string' || !command.trim()
      || !Array.isArray(args) || args.some(value => typeof value !== 'string')
      || (connection === 'web-ui' && (acpAgentBrand(command) !== 'antigravity' || args[0] !== 'acp'))
      || !env || typeof env !== 'object' || Array.isArray(env)
      || Object.values(env).some(value => typeof value !== 'string')
      || (enabled !== undefined && typeof enabled !== 'boolean')) {
      warn(`acpAgents 第 ${index + 1} 项无效，请检查来源 ID、名称和启动配置。`)
      return []
    }
    ids.add(id)
    return [{ id, name, command, args, env, ...(connection && { connection }),
      ...(mcpServers.length && { mcpServers }), ...(enabled !== undefined && { enabled }) }]
  })
}

/** 浏览器只能获得展示来源，不接收进程的命令、参数或环境。 */
export function acpAgentSource({ id, name, command, connection }) {
  const native = connection === 'agent-host'
  const brand = native ? 'grok' : acpAgentBrand(command)
  return { id, name, ...((native || connection === 'web-ui') && { connection }), ...(brand && { brand }) }
}

export function acpAgentMetadata(agents) {
  return agents.map(acpAgentSource)
}
