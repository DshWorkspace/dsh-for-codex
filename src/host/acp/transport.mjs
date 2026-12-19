import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { acpCapabilities, clientCapabilities } from './extensions.mjs'
import { sessionMcpServers } from './mcp-servers.mjs'
import { antigravityHome } from './antigravity-history.mjs'
import { grokAcpTimings } from './grok/acp-timing.mjs'
import pkg from '../../../package.json' with { type: 'json' }

export class AcpHostError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

/** SDK 和子进程异常可以携带运行路径、参数或凭据。只返回 Host 自己的错误文本。 */
export function publicAcpError(error) {
  if (error instanceof AcpHostError) return error
  if (error?.data?.reason === 'thread_active_writer') return new AcpHostError('另一客户端正在写入此会话，暂时只能查看。', 409)
  if (error?.code === -32000) return new AcpHostError('请先使用 Agent 的原生客户端完成登录。', 403)
  if (error?.code === -32601) return new AcpHostError('此 Agent 未提供该操作。', 409)
  if (error?.code === -32003) return new AcpHostError('Agent 额度已用尽，请检查账户额度。', 429)
  return new AcpHostError('ACP Agent 未能完成操作。')
}

/** 一种配置只启动一个连接。网页请求不参与计算启动命令、环境和工作目录。 */
export function openAcpTransport(subprocess, config, ownerSignal, update, permission) {
  ownerSignal.throwIfAborted()
  const child = subprocess.spawn({
    argv: [config.command, ...(config.args ?? [])],
    cwd: process.cwd(),
    env: config.env,
    signal: ownerSignal,
    graceMs: 1_000,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  })
  // DSH 管理进程树和环境。SDK 只读取标准输出，诊断流中的凭据不进入网页日志。
  child.stderr?.resume()
  if (!child.stdin || !child.stdout) {
    child.terminate()
    void child.done.catch(() => {})
    throw new AcpHostError('ACP Agent 无法打开 stdio。')
  }
  const app = client()
  // SDK 内部的 ActiveSession 会先按 v1 校验 session/update，早于 onNotification。
  // 让扩展事件也按原始到达顺序走同一 SDK 分派，保留 v2 和厂商新增的事件类型。
  const wire = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
  const sessionUpdate = '_dsh/session_update'
  const readable = wire.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      controller.enqueue(message?.method === methods.client.session.update ? { ...message, method: sessionUpdate } : message)
    },
  }))
  const raw = value => value
  for (const method of [sessionUpdate, '_session/list/changes', '_x.ai/session/update', '_x.ai/session_notification', '_x.ai/queue/changed',
    '_x.ai/session/interjection', '_x.ai/models/update', 'quota/status_update', 'elicitation/complete']) {
    app.onNotification(method, raw, ({ params }) => update(method === sessionUpdate ? 'session/update' : method, params))
  }
  for (const method of [methods.client.session.requestPermission, methods.client.elicitation.create,
    '_x.ai/ask_user_question', '_x.ai/exit_plan_mode']) {
    app.onRequest(method, raw, ({ params, signal }) => permission(method, params, signal))
  }
  const connection = app.connect({ writable: wire.writable, readable })
  const disconnected = new AcpHostError('ACP Agent 连接已断开。', 503)
  const stop = () => connection.close(disconnected)
  void child.done.then(stop, stop)
  ownerSignal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => connection.close(new AcpHostError('等待 ACP Agent 初始化超时。', 504)), 15_000)
  timeout.unref()
  connection.signal.addEventListener('abort', () => {
    clearTimeout(timeout)
    ownerSignal.removeEventListener('abort', stop)
    child.terminate()
  }, { once: true })
  const info = { name: pkg.name, title: 'DSH Web', version: pkg.version }
  const initialize = version => connection.agent.request(methods.agent.initialize, version === 2
    ? { protocolVersion: 2, capabilities: clientCapabilities, info }
    : { protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo: info })
  const version = config.env?.CLAUDE_AGENT_ACP_PROTOCOL === 'v2' ? 2 : PROTOCOL_VERSION
  const ready = initialize(version).catch(error => {
    if (version === 1 && error?.code === -32022 && error.data?.supported?.includes(2)) return initialize(2)
    throw error
  }).then(acpCapabilities).catch(error => {
    const failure = publicAcpError(error)
    connection.close(failure)
    throw failure
  }).finally(() => clearTimeout(timeout))
  return { agent: connection.agent, signal: connection.signal, ready, close: reason => connection.close(reason),
    antigravityHome: antigravityHome(config),
    grokTimings: info => grokAcpTimings(config, info, connection.signal),
    mcpServers: capabilities => sessionMcpServers(config, capabilities) }
}
