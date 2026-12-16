import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import parse from 'shell-quote/parse.js'
import { modelToolOwners, nestedTools } from '../shared/model-call-tools.js'

// 只接受独立调用和字面量参数。不能从脚本里出现过 write_stdin 推断它实际执行了什么。
function pollSession({ name, input }) {
  if (name === 'write_stdin') {
    try {
      const args = JSON.parse(input)
      if (args.chars === '' || args.chars === undefined) return args.session_id
    } catch { /* 参数不全时没有轮询证据。 */ }
  }
  if (name !== 'exec' || !input?.includes('write_stdin')) return
  const body = /^\s*text\(\s*await\s+tools\.write_stdin\(\s*\{([^{}]*)\}\s*\)\s*\)\s*;?\s*$/u.exec(input)?.[1]
  if (!body) return
  let session
  for (const field of body.split(',')) {
    const arg = field.trim()
    if (!arg || /^(?:chars\s*:\s*(?:''|"")|(?:yield_time_ms|max_output_tokens)\s*:\s*\d+)$/.test(arg)) continue
    const id = /^session_id\s*:\s*(\d+)$/.exec(arg)
    if (!id || session != null) return
    session = Number(id[1])
  }
  return session
}

function pollResult(text, session) {
  // 直接工具的文本回执和 exec 输出的结构化回执都必须能区分运行中与退出。
  const running = /(?:^|\n)Process running with session ID (\d+)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n([\s\S]*)$/.exec(text)
  if (running && Number(running[1]) === session) return running[2] === ''
  const body = text.replace(/^Script completed\r?\nWall time [\d.]+ seconds\r?\nOutput:\s*/, '')
  try {
    const value = JSON.parse(body)
    if (typeof value?.output !== 'string') return
    if (Number.isInteger(value.exit_code)) return false
    if (value.session_id === session) return value.output === ''
  } catch { /* 脚本可以只打印部分输出，不能据此认定为空。 */ }
}

/** 同一响应可能有多个结果和多处截断，按受影响的模型调用标记一次。 */
export function recordToolResult(response, call, output) {
  const parts = Array.isArray(output) ? output.map(part => part?.text) : [output]
  const truncated = parts.some(text => typeof text === 'string'
    && /Warning: truncated output \(original token count: \d+\)|…\d+ tokens truncated…/u.test(text))
  if (truncated) response.truncated = true
  if (response.tools.length === 1) {
    const session = pollSession(call)
    const empty = Number.isSafeInteger(session) && parts.every(part => typeof part === 'string')
      ? pollResult(parts.join('\n'), session) : undefined
    if (empty !== undefined) {
      response.executions = 1
      if (empty && response.messageId === undefined) response.emptyPoll = true
      return true
    }
    // 批量轮询没有独立的 CommandExecution。只数不同的原生进程回执，不把整组归为空轮询。
    if (call.name === 'exec' && call.input?.includes('tools.write_stdin')) {
      const chunks = new Set()
      for (const text of parts) {
        if (typeof text !== 'string' || !text.startsWith('{"chunk_id":')) continue
        try {
          const value = JSON.parse(text)
          if (value.chunk_id && typeof value.output === 'string'
            && (Number.isInteger(value.session_id) || Number.isInteger(value.exit_code))) chunks.add(value.chunk_id)
        } catch { /* 截断后无法辨认进程回执。 */ }
      }
      if (chunks.size > 1) {
        response.executions = chunks.size
        return true
      }
    }
  }
  return truncated
}

function localPath(path) {
  if (typeof path !== 'string') return
  if (!path.startsWith('file:')) return path
  try { return fileURLToPath(path) } catch { return }
}

// 只解析成功执行的简单读命令。遇到变量、重定向或脚本不执行展开，也不访问文件。
function fileReads(item) {
  const directory = localPath(item.cwd)
  if (item.exit_code !== 0 || !directory || !isAbsolute(directory)) return
  const cmd = Array.isArray(item.command) ? item.command.at(-1) : item.command
  const reads = []
  if (typeof cmd === 'string' && /\b(cat|sed|head)\s/.test(cmd) && !/[\n$`<>]/.test(cmd)) {
    let cwd = directory
    let words
    try { words = parse(cmd) } catch { return }
    let start = 0
    for (let i = 0; i <= words.length; i++) {
      if (typeof words[i] === 'string') continue
      const [name, ...args] = words.slice(start, i)
      const op = words[i]?.op
      if (i !== words.length && !['&&', ';', '|'].includes(op)) break
      if (name === 'cd') {
        if (args.length !== 1 || op !== '&&' || /^[-~]/.test(args[0])) break
        cwd = resolve(cwd, args[0])
      } else {
        let range
        if (name === 'cat') range = '1-'
        if (name === 'sed' && args[0] === '-n' && args.length === 3) {
          const lines = /^(\d+)(?:,(\d+))?p$/.exec(args[1])
          if (lines) {
            range = lines[1] + '-' + (lines[2] ?? lines[1])
            args.splice(0, 2)
          }
        }
        if (name === 'head') {
          const count = /^-(?:n\s*)?(\d+)$/.exec(args.slice(0, args[0] === '-n' ? 2 : 1).join(' '))
          if (count) args.splice(0, args[0] === '-n' ? 2 : 1)
          range = '1-' + (count?.[1] ?? 10)
        }
        if (range && args.every(path => path && !/^[-~]/.test(path))) {
          for (const path of args) reads.push({ path: resolve(cwd, path), range })
        }
      }
      if (op === '|') break
      start = i + 1
    }
  }
  if (!reads.length) {
    for (const part of item.parsed_cmd ?? []) {
      const path = part.type === 'read' && localPath(part.path)
      if (path) reads.push({ path: resolve(directory, path) })
    }
  }
  return reads.length ? reads : undefined
}

/** 只保留原生完成事件的身份、时间和读文件范围。后台命令的完成时间可能跨越多个响应。 */
export function recordCompletedTool(turn, event) {
  const { item, started_at_ms: startedAtMs } = event
  if (!turn?.id || !item?.id || !item.type || ['declined', 'cancelled'].includes(item.status)) return
  const type = item.type[0].toLowerCase() + item.type.slice(1)
  if (!nestedTools.has(type)) return
  const tools = turn.completedTools ??= new Map()
  if (tools.has(item.id)) return
  const reads = type === 'commandExecution' ? fileReads(item) : undefined
  tools.set(item.id, { id: item.id, type, startedAtMs, reads })
  return true
}

/** 每批仅核对有变化的轮次。按调用顺序还原重复读取，晚到的结果可能补全更早的调用。 */
export function updateExecutions(turn) {
  if (!turn.completedTools) return
  const items = [...turn.completedTools.values()]
  const owners = modelToolOwners(turn.modelCalls, items, false)
  const groups = new Map()
  for (const item of items) {
    const call = owners.get(item.id)
    if (!call) continue
    const group = groups.get(call) ?? []
    group.push(item)
    groups.set(call, group)
  }
  const previous = new Map()
  for (const call of turn.modelCalls) {
    const group = groups.get(call)
    if (!group) continue
    let repeated
    for (const item of group) {
      for (const { path, range } of item.reads ?? []) {
        const last = previous.get(path)
        if (last) {
          repeated ??= []
          repeated.push({ path, range, previous: last.index, previousRange: last.range })
        }
        previous.set(path, { index: call.index, range })
      }
    }
    // 原生条目和脚本的回执可能指向相同的命令，不能相加。
    const count = Math.max(call.executions ?? 0, group.length)
    if (call.executions === count && isDeepStrictEqual(repeated, call.repeatedReads)) continue
    call.executions = count
    if (repeated) call.repeatedReads = repeated
    turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, call.index)
  }
}
