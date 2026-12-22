/** 仅 Host 明确构造的错误可直接返回给网页。 */
export class AcpHostError extends Error {
  constructor(message, status = 502, code) {
    super(message)
    this.status = status
    if (code) this.code = code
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
