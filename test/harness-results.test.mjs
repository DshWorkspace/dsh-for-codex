import assert from 'node:assert/strict'
import test from 'node:test'
import { projectCodexTurns } from '../src/client/native-chat/events.js'
import { createAcpEventProjector, projectAcpEvents } from '../src/client/native-acp/events.js'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { grokHistory } from '../src/host/acp/grok/history.mjs'
import { stepEntry } from '../src/host/acp/grok/projection.mjs'
import { formatAcpMarkdown } from '../src/host/session-markdown.mjs'

const cwd = '/work'
const command = 'git status --short'
const output = ' M example.txt\n[exit code: 7]'
const ask = [{ type: 'text', text: 'status' }]
const start = { kind: 'prompt', requestId: 'msg', time: 1, content: ask }
const reply = { kind: 'update', time: 4, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } }
const done = { kind: 'done', time: 5, stopReason: 'end_turn' }
const update = (fields, time = 2) => ({ kind: 'update', time, update: {
  sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'completed', ...fields,
} })
const codex = item => projectCodexTurns([{ id: 'turn', status: 'completed', items: [
  { id: 'msg', type: 'userMessage', content: ask }, { id: 'tool', status: 'completed', ...item },
  { id: 'answer', type: 'agentMessage', text: 'done' },
] }], { turnWorkingDirectories: { turn: cwd } })
const acp = (updates, capabilities = {}) => {
  const log = [start, ...updates, reply, done]
  const original = structuredClone(log)
  const entries = createAcpEventProjector('custom', cwd, capabilities)(log, 0, 'idle', new Map(), acpHistoryTurns(log, capabilities))
  assert.deepEqual(log, original)
  return entries
}

function card(entries) {
  const events = entries.map(row => row.event)
  const calls = events.filter(e => e.type === 'tool/call')
  const results = events.filter(e => e.type === 'tool/result')
  assert.equal(calls.length, 1)
  assert.equal(results.length, 1)
  const call = calls[0].data
  const { message, meta } = results[0].data
  assert.equal(message.toolCallId, call.callId)
  assert.equal(message.source.callId, call.callId)
  return { name: call.name, args: JSON.parse(call.arguments), text: message.content[0].text, failed: message.isError, meta }
}

const execute = { kind: 'execute', title: '用户可见的描述', rawInput: { command } }
const agy = { name: 'run_command', title: command, rawInput: { CommandLine: command }, rawOutput: { output, exit_code: 0 } }
function grokStep(success) {
  return stepEntry({ [success ? 'toolCallCompleted' : 'toolCallStarted']: {
    callId: 'tool', toolCall: { shellToolCall: { args: { command }, ...(success && { result: { success } }) } },
  } }, success ? 3 : 2)
}

test('同一命令经各来源生成相同的 DSH 工具、消息和步骤，输出末行不能伪造退出状态', () => {
  const sources = {
    codex: codex({ type: 'commandExecution', command, aggregatedOutput: output, exitCode: 0 }),
    agy: acp([update(agy)], { antigravity: true }),
    grokHost: acp([grokStep(), grokStep({ stdout: output, exitCode: 0 })], { agentHost: true }),
    grok: acp([update({ ...execute, rawOutput: { exit_code: 0, output } })], { grok: true }),
    claude: acp([update({ ...execute, _meta: { claudeCode: { toolName: 'Bash' }, terminal_output: { data: output },
      terminal_exit: { exit_code: 0 } } })], { claude: true }),
    custom: acp([update({ ...execute, rawOutput: { exitCode: 0, output } })]),
  }
  for (const [source, entries] of Object.entries(sources)) {
    assert.deepEqual(entries.map(row => row.event.type), ['turn/start', 'step/start', 'user/message', 'tool/call',
      'tool/result', 'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end'], source)
    const { name, args, text, failed } = card(entries)
    assert.deepEqual({ name, args, text, failed }, { name: 'bash', args: { command, description: command },
      text: output + '\n[exit code: 0]', failed: false }, source)
  }
})

test('ACP 同轮分片复用已发布前缀，迟到的完整消息从原位置重算后缀', () => {
  const project = createAcpEventProjector('custom', cwd)
  const message = (messageId, text, sessionUpdate = 'agent_message_chunk') => ({
    kind: 'update', time: 2, update: { sessionUpdate, messageId, content: { type: 'text', text } },
  })
  const log = [start, message('a', '[link](src/main.js)'), update({ ...execute }), message('b', 'tail')]
  const run = from => {
    const entries = project(log, from, 'running', new Map(), acpHistoryTurns(log))
    assert.deepEqual(entries, projectAcpEvents(log, 'running', 'custom', new Map(), cwd))
    return entries
  }
  const first = run(0)
  log.push(message('b', '2'))
  const second = run(4)
  const result = first.findIndex(entry => entry.event.type === 'tool/result')
  assert.ok(result > 0)
  for (let i = 0; i <= result; i++) assert.equal(second[i], first[i])
  assert.equal(first.at(-1).event.data.message.content[0].text, 'tail')
  assert.equal(second.at(-1).event.data.message.content[0].text, 'tail2')
  log.push(message('b', '3'), message('a', '[changed](other.js)', 'agent_message'))
  const changed = run(5)
  assert.equal(changed[3].event.data.message.content[0].text, '[changed](/work/other.js)')
  assert.equal(second[3].event.data.message.content[0].text, '[link](/work/src/main.js)')
  log.push(message('c', 'new'), done)
  const finished = run(7)
  assert.equal(finished[3], changed[3])
})

test('ACP 同一消息跨段追加正文、分片链接、代码和定义时与一次性解析相同', () => {
  const project = createAcpEventProjector('custom', cwd)
  const log = [start]
  for (const text of ['[a](a.js)\n\n', '下一段', ' [b', '](', 'b.js:12)', '\n\n', '```md\n',
    '[code](file)', '\n```\n\n', '[ref]', '\n\n[ref]: ', 'path.md', '\n\n', '正文']) {
    const from = log.length === 1 ? 0 : log.length
    log.push({ ...reply, update: { ...reply.update, content: { type: 'text', text } } })
    const entries = project(log, from, 'running', new Map(), acpHistoryTurns(log))
    assert.deepEqual(entries, projectAcpEvents(log, 'running', 'custom', new Map(), cwd))
  }
})

test('ACP 终端增量、迟到的退出状态和重放更新原工具，空输出不回退到参数或说明', () => {
  const capabilities = { claude: true, v2: true }
  const project = createAcpEventProjector('custom', cwd, capabilities)
  const terminal = { type: 'terminal', terminalId: 't' }
  const frame = (fields, time) => ({ kind: 'update', time, update: { sessionUpdate: 'terminal_update', terminalId: 't', ...fields } })
  const log = [start, update({ ...execute, status: 'in_progress', content: [terminal] })]
  const run = from => project(log, from, 'running', new Map(), acpHistoryTurns(log, capabilities))
  const first = run(0)
  assert.equal(first.at(-1).event.data.name, 'bash')
  assert.equal(first.at(-1).event.type, 'tool/call')
  const bytes = Buffer.from('输出')
  log.push(frame({ output: { data: bytes.subarray(0, 2).toString('base64') } }, 3),
    frame({ sessionUpdate: 'terminal_output_chunk', data: bytes.subarray(2).toString('base64') }, 4),
    update({ sessionUpdate: 'tool_call_update', status: 'completed' }, 5))
  const unknown = run(2)
  assert.equal(card(unknown).text, '输出')
  assert.equal(card(unknown).args.description, undefined)
  log.push(frame({ exitStatus: { exitCode: 3 } }, 6))
  const final = run(5)
  assert.equal(card(final).text, '输出\n[exit code: 3]')
  assert.equal(card(final).failed, false)
  assert.equal(card(unknown).text, '输出')
  assert.deepEqual(final, createAcpEventProjector('custom', cwd, capabilities)(log, 0, 'running', new Map(), acpHistoryTurns(log, capabilities)))
  assert.equal(card(acp([update({ ...execute, _meta: { terminal_output: { data: '' }, terminal_exit: { exit_code: 0 } },
    content: [{ type: 'content', content: { type: 'text', text: '说明' } }] })])).text, '')
})

test('ACP 终端分片与跨轮退出只重投影所属轮次及后缀', () => {
  const capabilities = { claude: true, v2: true }
  const project = createAcpEventProjector('claude', cwd, capabilities)
  const terminal = { type: 'terminal', terminalId: 't' }
  const log = [start, reply, done, { ...start, requestId: 'second' },
    update({ ...execute, content: [terminal] })]
  const run = from => project(log, from, 'running', new Map(), acpHistoryTurns(log, capabilities))
  const first = run(0)
  const prefix = first.findIndex(({ event }) => event.type === 'turn/end') + 1
  assert.ok(prefix > 0)
  log.push(update({ sessionUpdate: 'terminal_output_chunk', terminalId: 't', data: 'b2s=' }))
  const second = run(5)
  assert.equal(card(second).text, 'ok')
  log.push(done, { ...start, requestId: 'third' })
  run(6)
  log.push(update({ sessionUpdate: 'terminal_update', terminalId: 't', exitStatus: { exitCode: 1 } }))
  const last = run(8)
  assert.equal(card(last).text, 'ok\n[exit code: 1]')
  assert.equal(card(second).text, 'ok')
  for (let i = 0; i < prefix; i++) {
    assert.equal(second[i], first[i])
    assert.equal(last[i], first[i])
  }
  assert.deepEqual(last, projectAcpEvents(log, 'running', 'claude', new Map(), cwd, capabilities))
})

test('原生文件操作与 ACP 差异使用同一份路径和变更，失败时不展示已应用的补丁', () => {
  const changes = [{ path: 'a', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new\n' }]
  const content = [{ type: 'diff', path: 'a', oldText: 'old\n', newText: 'new\n' }]
  const native = card(codex({ type: 'fileChange', changes }))
  const standard = card(acp([update({ title: '修改', content })]))
  assert.equal(standard.name, 'edit')
  assert.deepEqual(standard.args, native.args)
  assert.deepEqual(standard.meta.diffs, native.meta.diffs)
  assert.equal(standard.meta.diffs[0], standard.meta.codexFileChanges[0].diffs[0])
  assert.equal(card(acp([update({ title: '修改', status: 'failed', content })])).meta?.diffs, undefined)
  const read = card(acp([update({ kind: 'read', title: '打开', rawInput: { file_path: 'a', offset: 3 } })], { claude: true }))
  assert.equal(read.name, 'read')
  assert.equal(read.args.file_path, '/work/a')
  assert.equal(read.args.offset, 3)
})

test('外部工具缺少操作对象时共用 title 首行，已有对象和失败原因优先', () => {
  const args = { token: 'secret', title: '  整理笔记\n全文说明' }
  const item = { type: 'mcpToolCall', tool: 'save', server: 'sample', arguments: args }
  const native = card(codex(item))
  const custom = card(acp([update({ title: 'save', rawInput: args })]))
  for (const result of [native, custom]) {
    assert.equal(result.meta.toolSummary, 'save · 整理笔记')
    assert.deepEqual(result.args, args)
  }
  const summary = extra => card(codex({ ...item, arguments: { ...args, ...extra } })).meta.toolSummary
  assert.equal(summary({ path: '/work/file' }), 'save · /work/file')
  assert.equal(summary({ extensions: ['png', 'jpg'] }), 'save · png, jpg')
  assert.equal(summary({ title: '  ' }), 'save · sample')
  assert.equal(summary({ title: 42 }), 'save · sample')
  const failed = card(codex({ ...item, status: 'failed', error: { message: '未连接' } }))
  assert.deepEqual(failed.meta, { codexToolError: 'save · 未连接' })
})

test('同名 MCP 和未知工具不能选中本地卡片，结构化失败保留原结果', () => {
  const args = { command: 'pwd', uri: 'system://boot' }
  const error = { content: [{ type: 'text', text: '服务暂时不可用\n更多信息' }] }
  const native = card(codex({ type: 'mcpToolCall', tool: 'bash', server: 'sample', arguments: args, result: error, status: 'failed' }))
  const claude = card(acp([update({ title: 'bash', rawInput: args, rawOutput: error, status: 'failed',
    _meta: { claudeCode: { toolName: 'mcp__sample__bash' } } })], { claude: true }))
  for (const result of [native, claude]) {
    assert.notEqual(result.name, 'bash')
    assert.equal(result.meta.codexToolError, 'bash · 服务暂时不可用')
    assert.deepEqual(result.args, args)
    assert.deepEqual(JSON.parse(result.text), error)
  }
  assert.notEqual(card(acp([update({ title: 'bash', rawInput: args })])).name, 'bash')
  assert.notEqual(card(acp([update({ ...execute, rawInput: {}, title: 'bash' })])).name, 'bash')
  assert.equal(card(acp([update({ ...execute, status: 'cancelled', rawOutput: 'cancelled' })])).failed, true)
})

test('ACP 导出沿用实际会话能力和工具解析，引用仍排除工具输入与结果', () => {
  const log = [start, update(agy), reply, done]
  const snapshot = { info: { sessionId: 's', cwd }, log, capabilities: { antigravity: true }, status: 'idle' }
  const tools = events => events.filter(e => e.type.startsWith('tool/'))
  assert.deepEqual(formatAcpMarkdown(snapshot, 'custom', tools), tools(acp([update(agy)], snapshot.capabilities).map(row => row.event)))
  assert.deepEqual(formatAcpMarkdown(snapshot, 'custom', tools, true), [])
})

test('Grok Agent Host 的非零退出在实时与 protobuf 历史保留输出、目录和耗时', async () => {
  // 2.0.21 的 agent.v1 记录，仅保留此命令、描述、失败回执与调用 ID。
  const data = {
    turn: 'CgYKAQESAQI=', 'AQ==': 'CgJnbw==',
    'Ag==': 'EkQKOwoeChVwcmludGYgdGVzdCAmJiBleGl0IDN6BWNoZWNrEhkSFxIFL3dvcmsYAyoEdGVzdDh9SgR0ZXN0ygMEdG9vbA==',
  }
  const peer = { caps: [], async call(method, { blobIds }) {
    assert.equal(method, 'GetSessionBlobs')
    return { blobs: blobIds.map(blobId => ({ blobId, data: data[blobId] })) }
  } }
  const replay = await grokHistory(peer, 's', { turns: ['turn'] }, new Map())
  const args = { command: 'printf test && exit 3', description: 'check' }
  const failure = { exitCode: 3, stdout: 'test', interleavedOutput: 'test', workingDirectory: cwd, executionTime: 125 }
  const live = stepEntry({ toolCallCompleted: { callId: 'tool', toolCall: { shellToolCall: { args, result: { failure } } } } }, 2)
  const projected = card(acp([live], { agentHost: true }))
  assert.deepEqual(projected, { name: 'bash', args: { ...args, workdir: cwd }, text: 'test\n[exit code: 3]',
    failed: false, meta: { codexDurationMs: 125 } })
  assert.deepEqual(card(acp(replay.slice(1), { agentHost: true })), projected)
  const grok = { 'x.ai/tool': { kind: 'execute', namespace: 'grok_build' } }
  const acpCall = update({ _meta: grok, title: 'run_terminal_command', rawInput: args,
    rawOutput: { type: 'Bash', exit_code: 3, current_dir: cwd, output: [116, 101, 115, 116] },
    content: [{ type: 'content', content: { type: 'text', text: 'test' } }] })
  assert.deepEqual(card(acp([acpCall], { grok: true })), { ...projected, meta: undefined })
})

test('Grok 未获批准的网页操作保留目标及原因，不计作已搜索或已访问', () => {
  for (const [name, args, target] of [
    ['webSearch', { searchTerm: 'test' }, { query: 'test' }],
    ['webFetch', { url: 'https://example.org' }, { url: 'https://example.org' }],
  ]) {
    const step = result => stepEntry({ [result ? 'toolCallCompleted' : 'toolCallStarted']: {
      callId: 'web', toolCall: { [name + 'ToolCall']: { args, result } },
    } }, result ? 3 : 2)
    const rejected = card(acp([step(), step({ rejected: { reason: 'denied' } })], { agentHost: true }))
    assert.deepEqual(rejected.args, target)
    assert.equal(rejected.failed, true)
    assert.equal(rejected.text, 'denied')
    assert.ok(!['web_search', 'web_fetch'].includes(rejected.name))
  }
})

test('ACP 的文件分组、网页查询和消息与已识别的原生工具共享语义', () => {
  const patch = { format: 'git_patch', text: '@@ -1 +1 @@\n-a\n+b\n' }
  const content = [{ type: 'diff', changes: [{ path: 'a' }], patch }, { type: 'diff', path: 'b', oldText: 'x', newText: 'y' }]
  const edited = card(acp([update({ content })]))
  assert.deepEqual(edited.args, { paths: ['/work/a', '/work/b'] })
  assert.deepEqual(edited.meta.codexFileChanges.map(file => file.diffs[0]), edited.meta.diffs)
  const rawInput = { query: 'query' }
  const search = card(codex({ type: 'webSearch', query: 'query', results: 'ok' }))
  assert.deepEqual(card(acp([update({ kind: 'fetch', rawInput, rawOutput: 'ok' })])), search)
  assert.deepEqual(card(acp([update({ name: 'search_web', rawInput, rawOutput: 'ok' })], { antigravity: true })), search)
  const message = card(acp([update({ rawInput: { to: 'worker', message: 'hi' },
    _meta: { claudeCode: { toolName: 'SendMessage' } } })], { claude: true }))
  assert.equal(message.name, 'send_message')
  assert.deepEqual(message.args, { target: 'worker', message: 'hi' })
})
