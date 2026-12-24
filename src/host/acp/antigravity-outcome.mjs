import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import protobuf from 'protobufjs'

// agy 1.5、1.6 的 steps.step_payload。只声明已与原生日志核对的字段，工具参数和调用栈不出库。
const { root } = protobuf.parse(`
syntax = "proto3";
message Step { Input input = 19; Reply reply = 20; Failure failure = 24; }
message Input { string text = 2; repeated Part parts = 3; repeated ArtifactComment artifacts = 7; }
message Part { string text = 1; }
message ArtifactComment { string uri = 1; string comment = 4; FullFile file = 5; Selections target = 6; uint32 approval = 7; }
message FullFile { Media media = 2; }
message Selections { repeated Selection items = 1; }
message Selection { TextSelection text = 1; ImageSelection image = 2; }
message TextSelection { string content = 1; }
message ImageSelection { Media cropped = 6; }
message Media { string mimeType = 1; bytes data = 2; }
message Reply { string text = 1; repeated bytes tools = 7; string visible = 8; }
message Failure { Detail detail = 3; }
message Detail { string message = 2; }
message Time { int64 seconds = 1; int32 nanos = 2; }
message Metadata { Time created = 1; Tool tool = 4; Time completed = 8; ModelUsage usage = 9; string execution = 12; Source source = 20; }
message ModelUsage { uint64 input = 2; uint64 output = 3; uint64 cached = 5; uint64 thinking = 9; uint64 response = 10; }
message Tool { string name = 2; }
message Source { uint32 step = 2; uint32 generation = 3; }
message Generation { Chat chat = 1; repeated uint32 steps = 2; string execution = 4; }
message Chat { Time firstToken = 11; }
message ParentReference { uint32 step = 2; string sessionId = 6; }
`)
const step = root.lookupType('Step')
const metadata = root.lookupType('Metadata')
const generation = root.lookupType('Generation')
const parentReference = root.lookupType('ParentReference')
const user = 14, planner = 15, failure = 17, done = 3
const endedTools = new Set([done, 6, 7]) // DONE、CANCELED、ERROR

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
  // 1.6.1 的原生 ERROR_MESSAGE 也会直接保存带状态码的错误，普通模型文字不能据此结算。
  const nativeStatus = native && /^[A-Z][A-Z_]+ \(code \d+\): /.test(message)
  if (!attempt && !nativeStatus && !/^(?:agent executor error|failed to construct executor|agent execution error): /i.test(message)) return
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

function milliseconds(time) {
  if (time) return Number(time.seconds) * 1000 + Math.round(time.nanos / 1e6)
}

/** agy 1.6.1 将截图直接保存在评论的选区内。一次只读事务只取日志里有评论的输入，
 * 不解析 URI 指向的文件。分支可能仍引用原会话的文件，核对时用步骤号和原生时间。 */
export function antigravityArtifactInputs(home, sessionId, candidates) {
  return readSteps(home, sessionId, db => {
    const lookup = db.prepare('SELECT metadata, step_payload FROM steps WHERE idx = ? AND step_type = ? AND status = ? AND step_format = 0')
    const results = new Map()
    for (const { entry } of candidates) {
      const row = lookup.get(Number(entry.update.messageId), user, done)
      if (!row?.metadata || !row.step_payload) continue
      try {
        const created = metadata.decode(row.metadata).created
        if (Number(created?.seconds) !== Math.floor(entry.time / 1000)) continue
        const input = step.decode(row.step_payload).input
        if (input?.artifacts.length) results.set(entry, input.artifacts)
      } catch { /* 单条损坏时保留该步的日志文字。 */ }
    }
    return results
  })
}

/** 分支会继承原会话的工具回执。parent_references 逐级记录祖先会话和保留的最后一步。 */
export function antigravityParentSteps(home, sessionId) {
  return readSteps(home, sessionId, db => {
    const parents = new Map()
    for (const { data } of db.prepare('SELECT data FROM parent_references ORDER BY idx').all()) {
      const ref = parentReference.decode(data)
      parents.set(ref.sessionId, ref.step)
    }
    return parents
  }) ?? new Map()
}

/** 启动行可能永久保留 RUNNING。定时器须有原生运行记录才展示，后台命令则保留到
 * 收到退出通知，或同一步骤的结束记录和当前空闲摘要互相印证。仅用于只读任务列表。 */
export function antigravityInactiveTasks(home, sessionId, jobs, idle) {
  const tasks = [...jobs.values()].filter(job => job.kind === 'task' && !job.result && (job.schedule || idle))
  if (!tasks.length) return new Set()
  return readSteps(home, sessionId, db => {
    const lookup = db.prepare('SELECT status, metadata FROM steps WHERE idx = ? AND step_type = 132')
    const inactive = new Set()
    for (const { id, schedule, step, time } of tasks) {
      const row = lookup.get(step)
      const item = row?.metadata && metadata.decode(row.metadata)
      const matches = Number(item?.created?.seconds) === Math.floor(time / 1000)
      if (schedule) {
        if (!matches || row.status !== 2) inactive.add(id)
      } else if (matches && item.tool?.name === 'run_command' && item.completed && endedTools.has(row.status)) {
        inactive.add(id)
      }
    }
    return inactive
  }) ?? new Set(tasks.filter(job => job.schedule).map(job => job.id))
}

/** transcript 只记步骤开始时间，精度为秒。按步骤位置、类型和时间核对同一份
 * SQLite 快照，只为每个输入的第一次生成读取原生首 Token 计时。 */
export function antigravityTimings(home, sessionId, rows) {
  if (!rows?.size) return rows
  return readSteps(home, sessionId, db => {
    const lookup = db.prepare('SELECT metadata FROM steps WHERE idx = ? AND step_type = ? AND status = ?')
    let timing, result, input
    function read(index, kind, time) {
      const data = lookup.get(index, kind, done)?.metadata
      if (!data) return
      const item = metadata.decode(data)
      const started = milliseconds(item.created)
      if (Math.floor(started / 1000) === Math.floor(time / 1000)) return { item, started }
    }
    for (const row of rows.values()) {
      const first = row.input !== input
      input = row.input
      if (row.compaction) continue
      if (row.timing && (!first || row.timing.ttftMs != null)) continue
      const reply = read(row.step, planner, row.time)
      if (!reply) continue
      const { completed, execution, source, usage } = reply.item
      const completedAt = milliseconds(completed)
      if (!(completedAt >= reply.started)) continue
      const values = { completedAt, callMs: completedAt - reply.started }
      // 同一秒内可能重写步骤。输入、缓存、输出和拆分全部核对后才能补入推理数。
      let tokens = row.usage
      if (tokens && usage && Object.hasOwn(usage, 'response') && Number(usage.input) === tokens.inputTokens
        && Number(usage.cached) === (tokens.cachedReadTokens ?? 0) && Number(usage.output) === tokens.outputTokens
        && Number(usage.thinking) + Number(usage.response) === tokens.outputTokens) {
        tokens = { ...tokens, reasoningTokens: Number(usage.thinking) }
      }
      if (first) {
        const start = read(Number(input), user, row.inputTime)
        if (start && start.started <= reply.started) {
          values.startedAt = start.started
          if (execution && source?.step === row.step) {
            // 生成信息可晚于步骤完成，旧库也可能没有该表。保留已核实的起止时间。
            if (timing === undefined) {
              try { timing = db.prepare('SELECT data FROM gen_metadata WHERE idx = ?') } catch { timing = null }
            }
            const data = timing?.get(source.generation)?.data
            const gen = data && generation.decode(data)
            const latency = milliseconds(gen?.chat?.firstToken)
            if (gen?.execution === execution && gen.steps.includes(row.step) && latency >= 0) {
              values.ttftMs = reply.started - start.started + latency
            }
          }
        }
      }
      if (row.timing && row.timing.startedAt === values.startedAt && row.timing.completedAt === completedAt
        && values.ttftMs == null) continue
      result ??= new Map(rows)
      result.set(row.step, { ...row, timing: values, usage: tokens })
    }
    return result
  }) ?? rows
}

/** 投递前保留步骤边界。首个 prompt 可能早于数据库创建。 */
export function antigravityBaseline(home, sessionId) {
  return readSteps(home, sessionId, (db, { dev, ino }) => ({
    dev, ino, index: db.prepare('SELECT max(idx) AS idx FROM steps').get().idx ?? -1,
  }))
}

/** agy 1.6.1 在生成正文（8）和等待用户交互（9）时，步骤先于 transcript 落盘。
 * 同批并行工具按 DSH 的问答优先级显示。两种在途状态都阻止会话交接。 */
export function antigravityPendingStep(home, sessionId) {
  return readSteps(home, sessionId, db => {
    const pending = db.prepare(`
      SELECT idx, status FROM steps
      WHERE idx >= (SELECT max(idx) FROM steps WHERE step_type IN (?, ?))
        AND status IN (8, 9)
    `).all(user, planner)
    const waiting = pending.filter(row => row.status === 9)
    if (!waiting.length) return pending.length ? 'generating' : false
    try {
      const lookup = db.prepare('SELECT metadata FROM steps WHERE idx = ?')
      for (const { idx } of waiting) {
        const data = lookup.get(idx).metadata
        if (data && metadata.decode(data).tool?.name === 'ask_question') return 'question'
      }
    } catch {
      // 旧库缺少工具元数据仍然能确认有等待步骤，不能因此释放写入权。
    }
    return 'approval'
  })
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
