import { fileURLToPath } from 'node:url'
import { CodexRpcError } from './app-server.mjs'
import { codexTaskToolsServerName, taskServers } from '../shared/codex-delegation.js'

export { codexTaskToolsServerName }
const toolProgram = fileURLToPath(new URL('./codex-task-tools.mjs', import.meta.url))

/** Codex 按线程启动 stdio 进程。自动批准工具调用，目标会话仍按自身权限执行任务。 */
export function codexTaskToolsConfig(socketPath, profileDirectory) {
  return {
    ['mcp_servers.' + codexTaskToolsServerName]: {
      command: process.execPath,
      args: [toolProgram, socketPath, ...(profileDirectory ? [profileDirectory] : [])],
      default_tools_approval_mode: 'approve',
      // wait_threads 的原生最长等待为两分钟，给最后一次状态读取留出时间。
      tool_timeout_sec: 130,
    },
  }
}

export async function hasThreadReadTool(request, threadId) {
  for (const serverName of taskServers) {
    const { data } = await request('mcpServerStatus/list', { threadId, serverName, detail: 'toolsAndAuthOnly' })
    if (data?.some(server => server.name === serverName && server.runtimeStatus === 'connected'
      && !server.toolsError && Object.hasOwn(server.tools ?? {}, 'read_thread'))) return true
  }
  return false
}

export async function requireThreadReadTool(request, threadId) {
  if (await hasThreadReadTool(request, threadId)) return
  throw new CodexRpcError({ code: -32600, message: '当前会话缺少可用的历史读取工具。可以保留引用草稿，或移除引用后继续发送。',
    data: { reason: 'thread-read-tool-unavailable' } })
}
