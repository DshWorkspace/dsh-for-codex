import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import protobuf from 'protobufjs'

// agy 1.5 的 steps.step_payload。只声明已与原生日志核对的字段，工具参数和调用栈不出库。
const { root } = protobuf.parse(`
syntax = "proto3";
message Step { Input input = 19; Reply reply = 20; Failure failure = 24; }
message Input { string text = 2; repeated Part parts = 3; }
message Part { string text = 1; }
message Reply { string text = 1; repeated bytes tools = 7; string visible = 8; }
message Failure { Detail detail = 3; }
message Detail { string message = 2; }
`)
const step = root.lookupType('Step')
const user = 14, planner = 15, failure = 17, done = 3

const errors = {
  timeout: ['TIMEOUT', 'Antigravity 等待模型响应超时。'],
  quota: ['RATE_LIMIT', 'Antigravity 额度不足或请求受到限流。'],
  auth: ['AUTH', 'Antigravity 身份验证失败，请核对登录状态。'],
  network: ['TRANSPORT', 'Antigravity 连接模型服务失败。'],
  invalid: ['INVALID_RESPONSE', 'Antigravity 未能生成有效回复。'],
  empty: ['EMPTY_RESPONSE', 'Antigravity 未返回有效回复，请检查后重试。'],
  service: ['SERVER', 'Antigravity 模型服务暂时不可用。'],
  failed: ['UNKNOWN', 'Antigravity 未能完成本轮请求。'],
}

export function antigravityError(reason) {
  const [errorCode, error] = errors[reason]
  return { stopReason: 'error', errorCode, error }
}

/** ACP 也会把执行器错误包成模型文字并返回 end_turn。仅识别独立的原生诊断，绝不转发原文。 */
export function antigravityDiagnostic(text, native = false) {
  if (typeof text !== 'string') return
  const value = text.trim()
  if (!native && !value.startsWith('⚠ ')) return
  const message = value.replace(/^⚠ /, '')
  if (message === 'Model produced invalid output.') return { kind: 'retry', reason: 'invalid' }
  const attempt = /^API error \(attempt (\d+)\): /i.exec(message)
  if (!attempt && !/^(?:agent executor error|failed to construct executor|agent execution error): /i.test(message)) return
  const reason = /stream idle timeout|context deadline exceeded|timed out/i.test(message) ? 'timeout'
    : /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|\b429\b/i.test(message) ? 'quota'
      : /UNAUTHENTICATED|API_KEY_INVALID|not logged in|\b(?:401|403)\b/i.test(message) ? 'auth'
        : /connection reset|request failed|connection refused|unexpected EOF|network is unreachable/i.test(message) ? 'network'
          : /UNAVAILABLE|\b50[0234]\b/i.test(message) ? 'service' : 'failed'
  if (!attempt) return { kind: 'failure', reason }
  const seconds = /\bretrying in (\d+(?:\.\d+)?)s\b/i.exec(message)?.[1]
  return { kind: 'retry', reason, attempt: Number(attempt[1]), ...(seconds && { seconds: Number(seconds) }) }
}

// 浏览器不能选择数据库。来源和会话须先经过 ACP 历史目录核验，不跟随跨会话的链接。
function readSteps(home, sessionId, read) {
  if (!home || !/^[\w-]+$/u.test(sessionId)) return
  const directory = join(home, 'conversations')
  const path = join(directory, sessionId + '.db')
  try {
    if (!lstatSync(directory).isDirectory()) return
    const file = lstatSync(path)
    if (!file.isFile() || file.nlink !== 1) return
    using db = new DatabaseSync(path, { readOnly: true })
    // 输入、末步及其正文必须来自同一个 SQLite 快照。关闭只读连接会一并释放读事务。
    db.exec('BEGIN')
    return read(db, file)
  } catch {
    // 并非每个版本都会保存本地步骤。缺表、锁定、原地替换或无法解码均不提供结束证据。
  }
}

/** 投递前保留步骤边界。首个 prompt 可能早于数据库创建。 */
export function antigravityBaseline(home, sessionId) {
  return readSteps(home, sessionId, (db, { dev, ino }) => ({
    dev, ino, index: db.prepare('SELECT max(idx) AS idx FROM steps').get().idx ?? -1,
  }))
}

/** 只核实本轮最后一步。重复内容按输入位置区分，已发送但尚未进入原生日志的插话阻止结算。 */
export function antigravityOutcome(home, sessionId, baseline, inputs, includeReply = false) {
  if (!inputs.length || inputs.some(text => !text)) return
  return readSteps(home, sessionId, (db, file) => {
    if (baseline?.ino != null && (file.dev !== baseline.dev || file.ino !== baseline.ino)) return
    const from = baseline?.index ?? -1
    const last = db.prepare('SELECT idx, step_type, status, step_format FROM steps ORDER BY idx DESC LIMIT 1').get()
    if (!last || last.idx <= from || last.status !== done || last.step_format !== 0
      || (last.step_type !== failure && (!includeReply || last.step_type !== planner))) return
    const rows = db.prepare('SELECT step_format, step_payload FROM steps WHERE step_type = ? AND idx > ? ORDER BY idx LIMIT ?')
      .all(user, from, inputs.length + 1)
    if (rows.length !== inputs.length || rows.some(({ step_format, step_payload }, i) => {
      if (step_format !== 0) return true
      const input = step.decode(step_payload).input
      return (input?.text || input?.parts.map(part => part.text).join(''))?.trim() !== inputs[i]
    })) return
    const payload = db.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(last.idx)
    const { reply, failure: error } = step.decode(payload.step_payload)
    if (last.step_type === failure) {
      const diagnostic = antigravityDiagnostic(error?.detail?.message, true)
      if (diagnostic) return { step: last.idx, diagnostic }
    } else if (reply && !reply.tools.length) {
      return { step: last.idx, answer: (reply.visible || reply.text).trim() }
    }
  })
}
