import { z } from 'zod'

const name = z.string().trim().min(1)
const pairs = z.array(z.object({ name, value: z.string() })).default([])
const servers = z.array(z.union([
  z.object({ name, type: z.literal('stdio').optional(), command: z.string().trim().min(1),
    args: z.array(z.string()).default([]), env: pairs }),
  z.object({ name, type: z.enum(['http', 'sse']), url: z.url({ protocol: /^https?$/ }), headers: pairs }),
])).refine(items => new Set(items.map(item => item.name)).size === items.length)

/** 只保留标准 MCP 字段。解析错误可能包含请求头或环境值，不能返回原始错误。 */
export function readMcpServers(value = []) {
  const result = servers.safeParse(value)
  return result.success ? result.data : undefined
}

/** 会话只接收当前来源协商成功的传输。v1 缺省支持 stdio，v2 须显式声明且类型必填。 */
export function sessionMcpServers(startup, capabilities) {
  const { v2, mcpCapabilities: supported } = capabilities
  return (startup.mcpServers ?? []).flatMap(server => {
    if (server.type === 'http' || server.type === 'sse') {
      if (v2 && server.type === 'sse') return []
      return supported?.[server.type] ? [server] : []
    }
    if (v2 && !supported?.stdio) return []
    const { name, command, args, env } = server
    return [{ name, command, args, env, ...(v2 && { type: 'stdio' }) }]
  })
}
