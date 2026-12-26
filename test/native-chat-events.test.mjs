import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { codexSubagentActivity } from '../src/client/native-chat/subagent-activity.js'
import { codexTurnChanges } from '../src/client/native-chat/turn-changes.js'
import { visualizeFence } from '../src/client/native-chat/visualize.js'
import { modelCallHeaders } from '../src/client/native-chat/model-calls.js'
import { delegatedPrompt } from '../src/shared/codex-delegation.js'

test('只对可信的工具区间判断并发，启动区间冲突时优先使用直接 ID', () => {
  const command = (id, startedAtMs, completedAtMs) => ({ id, type: 'commandExecution', startedAtMs, completedAtMs })
  const calls = [{ index: 0, tools: [{ id: 'first', start: 10, end: 80 }] },
    { index: 1, tools: [{ id: 'second', start: 60, end: 100 }] }]
  const items = [command('a', 11, 30), command('b', 20, 40), command('c', 39, 50),
    command('unknown', 66, 70), command('second', 65, 75), command('after', 90, 90), command('late', 12, 120)]
  const headers = modelCallHeaders(calls, { items })
  assert.equal(headers.get('a').mode, 'mixed')
  assert.equal(headers.get('late').number, 1)
  assert.equal(headers.has('unknown'), false)
  assert.equal(headers.get('second').number, 2)
  assert.equal(headers.get('second').mode, undefined)
  const open = [{ index: 2, tools: [{ id: 'current', start: 10 }] }]
  assert.equal(modelCallHeaders(open, { items, status: 'completed' }).size, 0)
  assert.equal(modelCallHeaders(open, { items: items.slice(1), status: 'inProgress' }).get('b').number, 3)
  const untimed = [command('first'), command('nested', 20, 30)]
  assert.equal(modelCallHeaders(calls, { items: untimed }).get('first').mode, undefined)
})

test('轮次改动按原生路径归组，保留同一文件的多次变更并排除拒绝项', () => {
  function edit(id, status, path, diff) {
    return { id, type: 'fileChange', status, changes: [{ path, diff, kind: { type: 'update' } }] }
  }
  const entries = projectCodexTurns([{ id: 'turn', status: 'completed', items: [
    edit('one', 'completed', 'a.txt', '@@ -1 +1 @@\n-old\n+middle'),
    edit('two', 'completed', 'a.txt', '@@ -1 +1 @@\n-middle\n+new'),
    edit('bad', 'declined', 'b.txt', '@@ -1 +1 @@\n-before\n+after'),
    edit('raw', 'completed', 'c.txt', 'opaque native patch'),
  ] }])
  let state
  for (const { event } of entries) {
    const match = codexTurnChanges.match(event)
    if (match?.role === 'start') state = codexTurnChanges.start({}, { event })
    if (match?.role === 'update') state = codexTurnChanges.update({ state }, { event })
  }
  const { value } = codexTurnChanges.buildLocationData({ state }, 'turn')
  assert.deepEqual(value.map(file => file.path), ['a.txt', 'c.txt'])
  assert.deepEqual(value[0].edits.map(change => change.diffs[0].newText), ['middle\n', 'new\n'])
  assert.equal(value[1].edits[0].raw, 'opaque native patch')
})
import { projectCodexTurns } from '../src/client/native-chat/events.js'

function turn(id, items, fields = {}) {
  return { id, startedAt: 100, completedAt: 200, status: 'completed', items, ...fields }
}

function types(entries, type) {
  return entries.map(({ event }) => event).filter(event => event.type === type)
}

test('委派只识别接收端的完整原生记录，保留普通输入、同名调用和不可解析的输出', () => {
  const text = delegatedPrompt('source', '原文')
  const output = { type: 'functionCallOutput', name: 'create_thread', namespace: 'codex_tui', output: text }
  const items = [
    { id: 'human', type: 'userMessage', content: [{ type: 'text', text }] },
    { id: 'caller', type: 'mcpToolCall', server: 'dsh_codex_tasks', tool: 'create_thread',
      arguments: { prompt: '原文' }, result: { threadId: 'new' } },
    { ...output, id: 'other', namespace: 'third-party' },
    { ...output, id: 'unknown', name: 'read_thread' },
    { ...output, id: 'partial', output: text.slice(0, -1) },
    { ...output, id: 'missing', output: delegatedPrompt('', '未标记来源') },
    { ...output, id: 'empty', output: delegatedPrompt('source', ' ') },
    { ...output, id: 'mixed', output: [{ type: 'input_text', text }, { type: 'input_image', image_url: 'image' }] },
  ]
  const entries = projectCodexTurns([turn('test', items)])
  assert.deepEqual(types(entries, 'user/message').map(({ data }) => [data.source.kind, data.content[0].text]), [['user', text]])
  assert.deepEqual(types(entries, 'tool/call').map(({ data }) => data.callId), items.slice(1).map(item => item.id))
  assert.equal(types(entries, 'tool/result').at(-1).data.message.content[0].text, JSON.stringify(items.at(-1).output, null, 2))
})

test('发送端仅在原生任务调用确认投递后标明目标，参数与回执不被展示数据改写', () => {
  const call = { type: 'mcpToolCall', server: 'codex_app', tool: 'send_message_to_thread', status: 'completed',
    arguments: { prompt: '继续', threadId: 'codex:target' } }
  const receipt = text => ({ content: [{ type: 'text', text }] })
  const result = receipt('{"threadId":"target"}')
  const items = [
    { ...call, id: 'sent', result },
    { ...call, id: 'created', server: 'codex_tui', tool: 'create_thread', arguments: { prompt: '任务' },
      result: { structuredContent: { threadId: 'new' } } },
    { ...call, id: 'unconfirmed', result: receipt('{"threadId":"target","state":"uncertain"}') },
    { ...call, id: 'bad-json', result: receipt('invalid') },
    { ...call, id: 'no-id', result: receipt('{}') },
    { ...call, id: 'wrong-server', server: 'other', result },
    { ...call, id: 'wrong-tool', tool: 'read_thread', result },
    { ...call, id: 'failed', result: { ...receipt('忙碌\n未投递'), isError: true } },
    { ...call, id: 'active', status: 'inProgress' },
  ]
  const entries = projectCodexTurns([turn('dispatch', items, { status: 'inProgress' })])
  const calls = types(entries, 'tool/call').map(({ data }) => data)
  const results = types(entries, 'tool/result').map(({ data }) => data)
  assert.equal(calls.length, items.length)
  assert.equal(results.length, items.length - 1)
  assert.deepEqual(JSON.parse(calls[0].arguments), call.arguments)
  assert.deepEqual(JSON.parse(results[0].message.content[0].text), result)
  assert.deepEqual(results.flatMap(row => row.meta?.codexDelegation ?? []), [
    { created: false, threadId: 'target' }, { created: true, threadId: 'new' },
    { created: false, failed: true, threadId: 'codex:target', reason: '忙碌\n未投递' },
  ])
  assert.equal(results.at(-1).message.isError, true)
})

test('超过 DSH 展示上限的委派仍能导出完整工具记录', async () => {
  const { formatCodexMarkdown } = await import('../src/host/session-markdown.mjs')
  const { formatSessionMarkdown } = await import('@deepseek-ai/dsh-session-log-export')
  const output = delegatedPrompt('source', '长正文'.repeat(7000) + '末尾')
  const item = { type: 'functionCallOutput', id: 'task', name: 'create_thread', namespace: 'codex_tui', output }
  const turns = [turn('task', [item])]
  const markdown = formatCodexMarkdown({ id: 'target' }, turns, formatSessionMarkdown)
  assert.ok(markdown.includes(output))
  assert.match(markdown, /create_thread/)
})

test('目标轮次用原生 DSH 用户气泡显示手动设定的目标', () => {
  const goalInput = { objective: '核对发布项', time: 99_990 }
  const entries = projectCodexTurns([
    turn('auto', [{ id: 'answer', type: 'agentMessage', text: '处理目标。' }]),
    turn('native', [{ id: 'saved', type: 'userMessage', content: [{ type: 'text', text: '/goal 核对发布项\n' }] }]),
  ], { goalInputs: { auto: goalInput, native: goalInput } })
  assert.deepEqual(types(entries, 'user/message').map(({ data, time }) => [data.id, data.content[0].text, time]), [
    ['codex:goal:auto', '/goal 核对发布项', 99_990], ['saved', '/goal 核对发布项\n', 100_000],
  ])
  assert.deepEqual(types(entries, 'user/message').map(({ data }) => data.source.codexGoal), [true, true])
})

test('达成提示只落在 Codex 确认完成目标的轮次尾部', () => {
  const completed = { timeUsedSeconds: 18 }
  const entries = projectCodexTurns([
    turn('first', []), turn('finish', []), turn('running', [], { status: 'inProgress' }),
  ], { goalCompletions: { finish: completed, running: completed } })
  assert.deepEqual(types(entries, 'turn/end').map(({ data }) => [data.codexTurnId, data.codexGoalCompletion]), [
    ['first', undefined], ['finish', completed],
  ])
})

test('压缩进行中使用原生生命周期，重开会话可看到完成状态', () => {
  const item = { id: 'compact', type: 'contextCompaction' }
  const running = projectCodexTurns([turn('turn', [item], { status: 'inProgress' })])
  assert.deepEqual(types(running, 'compaction/start').map(({ data }) => data.compactionId), ['compact'])
  assert.equal(types(running, 'compaction/end').length, 0)
  const finished = projectCodexTurns([turn('turn', [{ ...item, completedAtMs: 199_000 }])])
  assert.deepEqual(types(finished, 'compaction/end').map(({ data }) => data.compactionId), ['compact'])
})

test('原生审查目标和完成结果分别以进度与 Markdown 回复投影', () => {
  const entries = projectCodexTurns([turn('review', [
    { id: 'begin', type: 'enteredReviewMode', review: 'current changes' },
    { id: 'end', type: 'exitedReviewMode', review: '**Regression** in [entry](/work/a.js:4).' },
  ])])
  const [started, completed] = types(entries, 'assistant/message')
  assert.equal(started.data.codexPhase, 'commentary')
  assert.equal(started.data.message.content[0].text, 'current changes')
  assert.equal(completed.data.codexPhase, 'final_answer')
  assert.match(completed.data.message.content[0].text, /^\*\*Regression\*\* in \[entry\]/)
})

test('projects native user, commentary, visible reasoning and final text in their original order', () => {
  const source = turn('turn-id', [
    { id: 'user-id', type: 'userMessage', startedAtMs: 100_012,
      content: [{ type: 'text', text: '  user\ntext  ' }, { type: 'mention', name: 'file', path: '/work/a' }] },
    { id: 'comment-id', type: 'agentMessage', phase: 'commentary', text: 'Checking **now**.', completedAtMs: 101_234 },
    { id: 'empty-id', type: 'reasoning', summary: [' '], content: ['Internal reasoning'] },
    { id: 'summary-id', type: 'reasoning', summary: ['First paragraph.', ' ', 'Second paragraph.'] },
    { id: 'answer-id', type: 'agentMessage', phase: 'final_answer', text: 'final\n', completedAtMs: 199_900 },
  ])
  const entries = projectCodexTurns([source], { beforeSeq: 100, beforeTurn: 10, provider: 'openai', model: 'codex-model' })
  const [start] = types(entries, 'turn/start')
  const [end] = types(entries, 'turn/end')
  const [user] = types(entries, 'user/message')
  const assistants = types(entries, 'assistant/message')
  assert.equal(start.time, 100_000)
  assert.equal(start.data.codexTurnId, 'turn-id')
  assert.equal(end.time, 200_000)
  assert.equal(end.data.turn, 9)
  assert.equal(user.data.id, 'user-id')
  assert.equal(user.time, 100_012)
  assert.deepEqual(user.data.content, [{ type: 'text', text: '  user\ntext  ' }, { type: 'text', text: '/work/a' }])
  assert.deepEqual(assistants.map(({ data }) => [data.message.id, data.codexPhase, data.message.content]), [
    ['comment-id', 'commentary', [{ type: 'text', text: 'Checking **now**.' }]],
    ['summary-id', undefined, [{ type: 'reasoning', text: 'First paragraph.\n\n \n\nSecond paragraph.' }]],
    ['answer-id', 'final_answer', [{ type: 'text', text: 'final\n' }]],
  ])
  assert.deepEqual(assistants[0].data.message.source, { kind: 'model', provider: 'openai', model: 'codex-model' })
  assert.equal(assistants[0].time, 101_234)
  assert.equal(assistants[2].time, 199_900)
  assert.equal(typeof assistants[0].data.stream.length, 'number')
  assert.equal(new Set(assistants.map(({ data }) => data.step)).size, 3)
  assert.equal(types(entries, 'step/start')[0].data.step, 1)
  assert.ok(entries.every((entry, i) => entry.type === 'event' && entry.event.seq === 100 - entries.length + i))
})

function replyEnvelope(value) {
  return `<send_user_message_question_reply>\n${JSON.stringify(value)}\n</send_user_message_question_reply>`
}

test('将 Codex 原生提问与后续问答交给 DSH 渲染，保留普通输入以及问答 ID', () => {
  const reply = { questionItemId: '["request_user_input_async","question-source",0]', question: '环境？', answer: '测试环境' }
  const second = { questionItemId: 'desktop-legacy-source', question: '补充信息？', answer: '需要数据备份' }
  const nativeReply = replyEnvelope([reply, second])
  const entries = projectCodexTurns([
    turn('ask', [{ id: 'question-source', type: 'agentMessage', delivery: 'async', text: '请确认。', questions: [
      { title: reply.question, options: ['测试环境', '正式环境'] }, { title: second.question, options: null },
    ] }]),
    turn('reply', [
      { id: 'standalone-reply', type: 'userMessage', startedAtMs: 100_040, completedAtMs: 100_060,
        content: [{ type: 'text', text: `# Context from my IDE setup:\n\n## My request for Codex:\n${nativeReply}` },
          { type: 'mention', name: 'backup', path: '/work/backup.md' }] },
      { id: 'ordinary-user', type: 'userMessage', content: [{ type: 'text', text: `这是示例：${nativeReply}` }] },
      { id: 'ordinary-model', type: 'agentMessage', text: '完成。' },
    ]),
  ])
  const [question, final] = types(entries, 'assistant/message')
  assert.match(question.data.message.content[0].text, /^请确认。\n\n\*\*环境？\*\*\n\n- 测试环境\n- 正式环境\n\n\*\*补充信息？\*\*$/)
  assert.equal(final.data.message.content[0].text, '完成。')
  const [call] = types(entries, 'tool/call')
  const [result] = types(entries, 'tool/result')
  assert.equal(call.data.name, 'ask_user_question')
  assert.equal(call.data.callId, 'standalone-reply')
  assert.equal(call.time, 100_040)
  assert.equal(result.time, 100_060)
  assert.equal(result.data.meta.codexQuestionReply, true)
  const { questions } = JSON.parse(call.data.arguments)
  assert.deepEqual(questions.map(question => question.question), [reply.question, second.question])
  assert.deepEqual(questions[0].options, [{ label: '测试环境' }, { label: '正式环境' }])
  assert.equal(questions[1].options, undefined)
  assert.deepEqual(JSON.parse(result.data.message.content[0].text), { answers: [
    { id: questions[0].id, selected: [reply.answer] },
    { id: questions[1].id, selected: [], custom: second.answer },
  ] })
  assert.deepEqual(types(entries, 'user/message').map(({ data }) => data.id), ['ordinary-user'])
})

test('部分答复按原题序号关联选项，同名题目、自由输入和旧版条目 ID 各自保留', () => {
  const entries = projectCodexTurns([turn('partial', [
    { id: 'set', type: 'agentMessage', questions: [
      { title: '环境？', options: ['本地'] }, { title: '环境？', options: ['测试', '生产'] },
    ] },
    { id: 'legacy', type: 'agentMessage', questions: [{ title: '环境？', options: ['本地'] }] },
    { id: 'reply', type: 'userMessage', content: [{ type: 'text', text: replyEnvelope([
      { questionItemId: '["request_user_input_async","set",1]', question: '环境？', answer: '本地' },
      { questionItemId: 'legacy', question: '环境？', answer: '本地' },
      { questionItemId: 'missing', question: '环境？', answer: '测试' },
    ]) }] },
  ])])
  const { questions } = JSON.parse(types(entries, 'tool/call')[0].data.arguments)
  assert.deepEqual(questions.map(item => item.options), [
    [{ label: '测试' }, { label: '生产' }], [{ label: '本地' }], undefined,
  ])
  assert.deepEqual(JSON.parse(types(entries, 'tool/result')[0].data.message.content[0].text).answers, [
    { id: '0', selected: [], custom: '本地' }, { id: '1', selected: ['本地'] }, { id: '2', selected: [], custom: '测试' },
  ])
})

test('单条旧版问答可独立显示，问题没有附带自然语言正文时仍会显示', () => {
  const entries = projectCodexTurns([turn('question-only', [
    { id: 'question-source', type: 'agentMessage', text: '', questions: [{ title: 'Choose *literally*', options: null }] },
    { id: 'answer', type: 'userMessage', content: [{ type: 'text', text: replyEnvelope({
      questionItemId: 'question-source', question: 'Choose *literally*', answer: 'Choice',
    }) }] },
  ])])
  assert.equal(types(entries, 'assistant/message')[0].data.message.content[0].text, '**Choose \\*literally\\***')
  assert.equal(types(entries, 'tool/result')[0].data.message.id, 'answer')
})

test('projects command output and parsed or raw file changes into DSH tool entries', () => {
  const entries = projectCodexTurns([turn('turn-id', [
    { id: 'command-id', type: 'commandExecution', command: 'example --flag', cwd: '/work',
      status: 'failed', aggregatedOutput: 'native output\n', exitCode: 7, startedAtMs: 101_001, completedAtMs: 102_001 },
    { id: 'diff-id', type: 'fileChange', status: 'completed', changes: [
      { path: 'a.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
      { path: 'b.txt', kind: { type: 'add' }, diff: 'new file\n' },
    ] },
    { id: 'raw-id', type: 'fileChange', status: 'completed', changes: [
      { path: 'raw', kind: { type: 'update' }, diff: 'unparsed patch' },
    ] },
  ])])
  const [command, parsed, raw] = types(entries, 'tool/call')
  const [commandResult, parsedResult, rawResult] = types(entries, 'tool/result')
  assert.equal(command.data.name, 'bash')
  assert.equal(command.data.callId, 'command-id')
  assert.equal(JSON.parse(command.data.arguments).command, 'example --flag')
  assert.equal(command.time, 101_001)
  assert.equal(commandResult.time, 102_001)
  assert.equal(commandResult.data.message.source.callId, 'command-id')
  assert.equal(commandResult.data.message.content[0].text, 'native output\n\n[exit code: 7]')
  const unknown = projectCodexTurns([{ id: 'unknown', status: 'completed', items: [{
    id: 'no-code', type: 'commandExecution', command: 'pwd', status: 'failed', exitCode: null, aggregatedOutput: 'stopped',
  }] }]).find(({ event }) => event.type === 'tool/result').event.data.message
  assert.equal(unknown.content[0].text, 'stopped\n[exit code: null]')
  assert.equal(unknown.isError, true)
  assert.equal(commandResult.data.message.isError, false)
  assert.equal(commandResult.data.meta.cwd, '/work')
  assert.equal(parsed.data.name, 'edit')
  assert.equal(parsed.data.callId, 'diff-id')
  assert.deepEqual(parsedResult.data.meta.diffs, [
    { path: 'a.txt', oldText: 'old\n', newText: 'new\n' },
    { path: 'b.txt', oldText: null, newText: 'new file\n' },
  ])
  assert.equal(raw.data.name, 'fileChange')
  assert.equal(rawResult.data.message.content[0].text, 'raw\nunparsed patch')
})

test('一次多文件补丁保留一个编辑工具行及各文件自己的差异', () => {
  const update = '@@ -1 +1 @@\n-old\n+new\n'
  const entries = projectCodexTurns([turn('turn-id', [
    { id: 'patch', type: 'fileChange', status: 'completed', changes: [
      { path: 'one.txt', kind: { type: 'update' }, diff: update },
      { path: 'two.txt', kind: { type: 'update' }, diff: '原始补丁' },
    ] },
  ])], { turnWorkingDirectories: { 'turn-id': '/work' } })
  const calls = types(entries, 'tool/call')
  const results = types(entries, 'tool/result')
  assert.deepEqual(calls.map(({ data }) => [data.callId, data.name, JSON.parse(data.arguments)]), [
    ['patch', 'edit', { paths: ['/work/one.txt', '/work/two.txt'] }],
  ])
  assert.deepEqual(results.map(({ data }) => [data.message.toolCallId, data.meta.codexFileChanges]), [
    ['patch', [
      { path: '/work/one.txt', diffs: [{ path: '/work/one.txt', oldText: 'old\n', newText: 'new\n' }], raw: undefined },
      { path: '/work/two.txt', diffs: [], raw: '原始补丁' },
    ]],
  ])
})

test('网页操作把查询、地址和查找词交给工具行，输出只包含原生结果', () => {
  const queries = ['first', 'second']
  const url = 'https://example.org/'
  const results = [{ url, title: '命中' }]
  const entries = projectCodexTurns([turn('web', [
    { id: 'search', type: 'webSearch', query: 'first, second', action: { type: 'search', queries }, results },
    { id: 'open', type: 'webSearch', query: url, action: { type: 'openPage', url }, results: null },
    { id: 'find', type: 'webSearch', query: 'find', action: { type: 'findInPage', url, pattern: 'word' }, results: [] },
    { id: 'legacy', type: 'webSearch', query: 'single' },
  ])])
  assert.deepEqual(types(entries, 'tool/call').map(({ data }) => [data.name, JSON.parse(data.arguments)]), [
    ['web_search', { queries }], ['web_fetch', { url }], ['web_search', { url, pattern: 'word' }], ['web_search', { query: 'single' }],
  ])
  const output = types(entries, 'tool/result').map(({ data }) => data.message.content[0].text)
  assert.deepEqual(JSON.parse(output[0]), results)
  assert.deepEqual(output.slice(1), ['', '[]', ''])
})

test('子智能体调用区分创建后返回的线程和调用时指定的目标，提示词只出现在输入', () => {
  const agentsStates = { child: { status: 'running' } }
  const base = { type: 'collabAgentToolCall', receiverThreadIds: ['child'], agentsStates, status: 'completed' }
  const entries = projectCodexTurns([turn('delegate', [
    { ...base, id: 'spawn', tool: 'spawnAgent', prompt: '检查', model: 'test', reasoningEffort: 'high' },
    { ...base, id: 'send', tool: 'sendMessage', prompt: '补充', model: null, reasoningEffort: null },
  ])])
  assert.deepEqual(types(entries, 'tool/call').map(({ data }) => JSON.parse(data.arguments)), [
    { prompt: '检查', model: 'test', reasoningEffort: 'high' },
    { target: 'child', message: '补充' },
  ])
  assert.deepEqual(types(entries, 'tool/result').map(({ data }) => JSON.parse(data.message.content[0].text)), [
    { status: 'completed', receiverThreadIds: ['child'], agentsStates }, { status: 'accepted', agentsStates },
  ])
})

test('发送中和失败的 Agent 调用没有送达回执，同名 MCP 工具和用户引用保持原样', () => {
  const send = { type: 'collabAgentToolCall', tool: 'sendMessage', receiverThreadIds: ['child'], prompt: 'gAAAAHidden_123==' }
  const text = 'Message Type: MESSAGE\nTask name: /root\nSender: /root/other\nPayload:\n原文'
  const entries = projectCodexTurns([turn('delegate', [
    { id: 'ask', type: 'userMessage', content: [{ type: 'text', text }] },
    { ...send, id: 'pending', status: 'inProgress' },
    { ...send, id: 'failed', status: 'failed' },
    { type: 'mcpToolCall', id: 'mcp', tool: 'sendMessage', arguments: { prompt: text }, status: 'completed', result: 'ok' },
  ], { status: 'inProgress' })])
  assert.deepEqual(types(entries, 'user/message').map(({ data }) => [data.source.kind, data.content[0].text]), [['user', text]])
  const calls = types(entries, 'tool/call').map(({ data }) => [data.name, JSON.parse(data.arguments)])
  assert.deepEqual(calls[0], ['send_message', { target: 'child', message: '正文已加密' }])
  assert.deepEqual(calls[2], ['sendMessage', { prompt: text }])
  const results = types(entries, 'tool/result').map(({ data }) => data.message)
  assert.deepEqual(results.map(item => [item.id, item.isError]), [['failed', true], ['mcp', false]])
  assert.equal(JSON.parse(results[0].content[0].text).status, 'failed')
  assert.doesNotMatch(JSON.stringify(entries), /gAAAAHidden/)
})

test('图片生成保留修订提示词和参考图，真实返回与失败原因不混入输入', () => {
  const inputImages = [{ path: 'original.png', sha256: 'hash' }]
  const failure = { type: 'usageLimitExceeded', limitId: 'images', resetsAt: null }
  const entries = projectCodexTurns([turn('generate', [
    { id: 'image', type: 'imageGeneration', revisedPrompt: '画一棵树', inputImages, transparentBackground: false,
      fileId: 'tree', savedPath: '/repo/tree.png', status: 'completed' },
    { id: 'fail', type: 'imageGeneration', revisedPrompt: null, status: 'failed', failure },
  ])])
  assert.deepEqual(JSON.parse(types(entries, 'tool/call')[0].data.arguments),
    { revisedPrompt: '画一棵树', inputImages, transparentBackground: false })
  const [image, failed] = types(entries, 'tool/result').map(({ data }) => data.message)
  assert.deepEqual(JSON.parse(image.content[0].text), { fileId: 'tree', savedPath: '/repo/tree.png' })
  assert.equal(failed.isError, true)
  assert.deepEqual(JSON.parse(failed.content[0].text), failure)
})

test('仅原生生成成功的图片带预览引用，工具事件不携带生成图字节', () => {
  const result = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ'
  const item = { type: 'imageGeneration', id: 'image', status: 'completed', result, generationId: 'generated',
    savedPath: 'tree.png', imageMetadata: { width: 1 } }
  const entries = projectCodexTurns([turn('generate', [
    item,
    { ...item, id: 'inline', savedPath: undefined },
    { ...item, id: 'file', result: '' },
    { ...item, id: 'failed', status: 'failed', failure: { type: 'usageLimitExceeded' } },
    { type: 'imageGeneration', id: 'ref', status: 'completed', fileId: 'opaque' },
    { type: 'mcpToolCall', id: 'other', tool: 'imageGeneration', status: 'completed', result: 'text' },
  ])], { turnWorkingDirectories: { generate: '/repo' } })
  assert.ok(!JSON.stringify(entries).includes(result))
  assert.equal(types(entries, 'tool/call')[0].data.name, 'imageGeneration')
  const [image, inline, file, failed, ref, other] = types(entries, 'tool/result').map(event => event.data)
  assert.deepEqual(image.meta, { codexImageGeneration: 'generate', codexImageView: null, path: '/repo/tree.png' })
  assert.deepEqual(JSON.parse(image.message.content[0].text), {
    generationId: 'generated', savedPath: 'tree.png', imageMetadata: { width: 1 },
  })
  assert.equal(inline.meta.codexImageGeneration, 'generate')
  assert.equal(inline.meta.path, undefined)
  assert.deepEqual(file.meta, image.meta)
  assert.equal(failed.meta, undefined)
  assert.equal(ref.meta, undefined)
  assert.equal(other.meta, undefined)
  assert.equal(other.message.content[0].text, 'text')
})

test('MCP 和动态工具保留自带参数，空结果不会变成完整事件', () => {
  const entries = projectCodexTurns([turn('tools', [
    { id: 'mcp', type: 'mcpToolCall', tool: 'sleep', arguments: { seconds: 2 }, durationMs: 2100,
      status: 'failed', error: { message: 'timeout' } },
    { id: 'dynamic', type: 'dynamicToolCall', tool: 'imageView', arguments: { url: 'test' }, status: 'completed', contentItems: null },
  ])])
  assert.deepEqual(types(entries, 'tool/call').map(({ data }) => JSON.parse(data.arguments)), [{ seconds: 2 }, { url: 'test' }])
  const [mcp, dynamic] = types(entries, 'tool/result').map(({ data }) => data.message)
  assert.deepEqual(JSON.parse(mcp.content[0].text), { message: 'timeout' })
  assert.equal(dynamic.content[0].text, '')
})

for (const [server, program] of [['cua_repl', 'cua_run_code'], ['node_repl', 'run_code']]) {
  test(`${server} 只识别原生服务的脚本调用，缺少标题不泄露脚本，失败保留原因`, () => {
    const base = { type: 'mcpToolCall', server, tool: 'js', status: 'completed',
      arguments: { code: 'const data = await read()', title: '  ' } }
    const entries = projectCodexTurns([turn('tools', [
      { ...base, id: 'unnamed' },
      { ...base, id: 'failed', status: 'failed', arguments: { ...base.arguments, title: '读取数据\n详情' },
        error: { message: '连接中断\n详细原因' } },
      { ...base, id: 'other', server: 'other' },
      { ...base, id: 'reset', tool: 'js_reset' },
      { ...base, id: 'malformed', arguments: { title: '原生调用' } },
      { ...base, id: 'dynamic', type: 'dynamicToolCall' },
    ])])
    const calls = types(entries, 'tool/call').map(({ data }) => data)
    assert.deepEqual(calls.map(call => call.name), [
      program, program, 'other.js', server + '.js_reset', server + '.js', server + '.js',
    ])
    assert.equal(JSON.parse(calls[0].arguments).description, server + '.js')
    assert.equal(JSON.parse(calls[1].arguments).description, '读取数据 · 连接中断')
    const failed = types(entries, 'tool/result')[1].data.message
    assert.equal(failed.isError, true)
    assert.deepEqual(JSON.parse(failed.content[0].text), { message: '连接中断\n详细原因' })
  })
}

test('Codex 工具失败摘要只取显式错误或文本块，保留原回执及成功状态', () => {
  const base = { type: 'mcpToolCall', tool: 'lookup', status: 'failed' }
  const content = [{ type: 'image', data: 'opaque' }, { type: 'text', text: '  ' },
    { type: 'text', text: '\n invalid input\r\nmore details' }]
  const result = { content, structuredContent: null, _meta: null }
  const items = [
    { ...base, id: 'protocol', error: { message: 'timeout' } },
    { ...base, id: 'tool', result },
    { ...base, id: 'other', result: { content: [{ type: 'text', text: "An error occurred invoking 'nested': busy" }] } },
    { ...base, id: 'empty', result: { content: [] } },
    { ...base, id: 'success', status: 'completed', result },
    { id: 'dynamic', type: 'dynamicToolCall', tool: 'request', success: false,
      contentItems: [{ type: 'inputText', text: 'rejected' }] },
  ]
  const entries = projectCodexTurns([turn('tools', items)])
  const results = types(entries, 'tool/result').map(event => event.data)
  assert.deepEqual(results.map(row => row.meta?.codexToolError), [
    'lookup · timeout', 'lookup · invalid input', "lookup · An error occurred invoking 'nested': busy",
    'lookup', undefined, 'request · rejected',
  ])
  assert.deepEqual(results.map(row => row.message.isError), [true, true, true, true, false, true])
  assert.deepEqual(JSON.parse(results[1].message.content[0].text), result)
})

test('Codex 协作等待进入 DSH 原生等待工具行，保留目标、结果和超时状态', () => {
  const wait = {
    type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'completed', message: '检查完成' } },
  }
  const entries = projectCodexTurns([turn('wait', [
    { ...wait, id: 'waiting', status: 'inProgress', agentsStates: {} },
    { ...wait, id: 'returned', status: 'completed' },
    { ...wait, id: 'timeout', status: 'completed', receiverThreadIds: [], agentsStates: {} },
    { ...wait, id: 'failed', status: 'failed', agentsStates: { child: { status: 'errored', message: '任务失败' } } },
    { id: 'mcp', type: 'mcpToolCall', tool: 'wait', status: 'completed', arguments: { seconds: 1 }, result: 'done' },
  ], { status: 'inProgress' })])
  const calls = types(entries, 'tool/call').map(({ data }) => [data.callId, data.name, JSON.parse(data.arguments)])
  assert.deepEqual(calls, [
    ['waiting', 'wait_agent', { targets: ['child'] }],
    ['returned', 'wait_agent', { targets: ['child'] }],
    ['timeout', 'wait_agent', { targets: [] }],
    ['failed', 'wait_agent', { targets: ['child'] }],
    ['mcp', 'wait', { seconds: 1 }],
  ])
  const [returned, timeout, failure, mcp] = types(entries, 'tool/result').map(({ data }) => data.message)
  assert.deepEqual(JSON.parse(returned.content[0].text).agentsStates, wait.agentsStates)
  assert.equal(JSON.parse(returned.content[0].text).timedOut, false)
  assert.equal(JSON.parse(timeout.content[0].text).timedOut, true)
  assert.equal(failure.isError, true)
  assert.equal(JSON.parse(failure.content[0].text).timedOut, false)
  assert.equal(mcp.content[0].text, 'done')
})

test('只有子智能体活动的工作过程也能使用 DSH 原生轮次折叠', async () => {
  const projector = '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/turn-process-presentation.ts'
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(import.meta.resolve(projector))],
    bundle: true, write: false, format: 'esm', platform: 'node',
  })
  const { ChatTurnProcessProjector } = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`)
  const entries = projectCodexTurns([turn('delegation', [
    { id: 'started', type: 'subAgentActivity', kind: 'started', agentPath: '/root/review', agentThreadId: 'child' },
    { id: 'completed', type: 'subAgentActivity', kind: 'completed', agentPath: '/root/review', agentThreadId: 'child' },
    { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '检查结束。' },
  ])])
  const [start] = types(entries, 'turn/start')
  const [answer] = types(entries, 'assistant/message')
  const location = { kind: 'turn', turn: { turn: start.data.turn, status: 'closed', start } }
  const control = { key: 'control', kind: 'turn-process', location, data: {
    controlAnchorSeq: answer.seq, processStartSeq: start.seq, answerAnchorSeq: answer.seq, answerStep: answer.data.step,
  } }
  const activities = entries.flatMap(({ event }) => {
    const match = codexSubagentActivity.match(event)
    return match ? [codexSubagentActivity.buildViewNode({ ...match, key: match.id, start: { event, location }, state: event.data })] : []
  })
  const nodes = new Map([control, ...activities].map(node => [node.key, node]))
  const keys = [...nodes.keys()]
  const presentation = new ChatTurnProcessProjector()
  presentation.replace(keys, { getTurn: () => keys }, nodes)

  assert.equal(presentation.get(control).hasNonReplyProcess, true)
  assert.equal(presentation.get(control).hasExternalProcess, true)
})

test('older pages prepend without changing previously published sequence or turn identities', () => {
  const first = turn('older-turn', [{ id: 'older-message', type: 'agentMessage', text: 'Older' }])
  const second = turn('newer-turn', [{ id: 'newer-message', type: 'agentMessage', text: 'Newer' }])
  const recent = projectCodexTurns([second])
  const { seq, data } = recent[0].event
  const older = projectCodexTurns([first], { beforeSeq: seq, beforeTurn: data.turn })
  assert.deepEqual([...older, ...recent], projectCodexTurns([first, second]))
  assert.ok(older[0].event.seq > 0)
  assert.deepEqual(projectCodexTurns([]), [])
})

test('uses known dates for older records and preserves failed, interrupted and still-running turns', () => {
  const entries = projectCodexTurns([
    turn('failed', [{ id: 'legacy', type: 'userMessage', content: [{ type: 'text', text: 'legacy' }] }],
      { status: 'failed', error: { message: 'Native error message' }, startedAt: null, completedAt: null }),
    turn('interrupted', [], { status: 'interrupted', error: { message: 'Native interruption' } }),
    turn('active', [{ id: 'active-tool', type: 'mcpToolCall', tool: 'nativeTool', status: 'inProgress', arguments: {} }],
      { status: 'inProgress', completedAt: null }),
  ], { createdAt: 95 })
  assert.equal(types(entries, 'user/message')[0].time, 95_000)
  assert.deepEqual(types(entries, 'turn/end').map(({ data }) => data.reason), [
    { kind: 'error', error: { code: 'UNKNOWN', message: 'Native error message' } },
    { kind: 'aborted', reason: { kind: 'legacy' } },
  ])
  assert.deepEqual(types(entries, 'turn/end')[1].data.codexError, { message: 'Native interruption' })
  assert.equal(types(entries, 'tool/call')[0].data.name, 'nativeTool')
  assert.equal(types(entries, 'tool/result').length, 0)
  assert.equal(entries.at(-1).event.type, 'tool/call')
})

test('Markdown 导出保留内置工具的原始 MCP 名称、参数与浏览器完成标记', async () => {
  const { formatCodexMarkdown } = await import('../src/host/session-markdown.mjs')
  const { formatSessionMarkdown } = await import('@deepseek-ai/dsh-session-log-export')
  const tools = [
    { server: 'cua_repl', tool: 'js', arguments: { title: '查看浏览器', code: 'await cua.getState()' } },
    { server: 'node_repl', tool: 'js', arguments: { title: '核对数据', code: 'nodeRepl.write(1)', timeout_ms: 1000 } },
    { server: 'codex_apps', tool: 'sound.generate_audio', arguments: { seconds: 5.8, caption: { description: '音效' } } },
    { server: 'codex_apps', tool: 'video_understanding.video_view', arguments: { source_ref: 'video', start: 0, end: 12, fps: 4 } },
  ].map((tool, i) => ({ type: 'mcpToolCall', id: String(i), status: 'completed', result: { content: [] }, ...tool }))
  const marker = '::browser-complete{title="检查完成"}'
  const history = turn('browser', [...tools, { id: 'end', type: 'agentMessage', phase: 'commentary', text: marker }])
  const markdown = formatCodexMarkdown({ id: 'thread' }, [history], formatSessionMarkdown)
  for (const tool of tools) {
    assert.ok(markdown.includes(tool.server + '.' + tool.tool))
    assert.ok(markdown.includes(JSON.stringify(tool.arguments, null, 2)))
  }
  assert.ok(markdown.includes(marker))
})

test('独立的浏览器完成进度只显示标题，保留消息身份和示例', () => {
  const title = 'Checked browser access availability'
  const marker = `::browser-complete{title="${title}"}`
  const item = { id: 'complete', type: 'agentMessage', phase: 'commentary', text: marker }
  const examples = [`说明 ${marker}`, `${marker}\n说明`, '    ' + marker, '```\n' + marker + '\n```',
    '::browser-complete{title=""}', '::browser-complete{title="未结束', '::browser-complete{title="a" other="b"}']
  const history = turn('browser', [
    { type: 'userMessage', id: 'prompt', content: [{ type: 'text', text: marker }] },
    item, { ...item, id: 'quoted', text: '::browser-complete{title="核对 \\"页面\\" [链接](file)"}' },
    ...examples.map((text, i) => ({ ...item, id: String(i), text })),
    { ...item, id: 'final', phase: 'final_answer' },
  ])
  const entries = projectCodexTurns([history])
  assert.equal(types(entries, 'user/message')[0].data.content[0].text, marker)
  const replies = types(entries, 'assistant/message').map(({ data }) => data)
  assert.deepEqual([replies[0].message.id, replies[0].codexPhase], ['complete', 'commentary'])
  assert.deepEqual(replies.map(row => row.message.content[0].text), [
    title, '核对 "页面" &#91;链接&#93;(file)', ...examples, marker,
  ])
})

test('在助手正文原位投影 Visualize，原样保留用户输入和代码中的引用', () => {
  const moon = 'visualize{"path":"/work/moon phases.html"}'
  const wide = 'visualize{"path":"/work/compare.html","mode":"wide","title":"比较"}'
  const invalid = 'visualize{"path":"relative.html"}'
  const examples = ['```codex-visualize', moon, '```', '', `    ${wide}`, '', '`code', moon, 'example`', '', '<!--', wide, '-->'].join('\n')
  const input = [
    { id: 'user', type: 'userMessage', content: [{ type: 'text', text: moon }] },
    { id: 'assistant', type: 'agentMessage', text: `说明\n${moon}\n中间\n${wide}\n\n${examples}\n\n${invalid}` },
  ]
  const entries = projectCodexTurns([turn('visualize', input)])
  assert.equal(types(entries, 'user/message')[0].data.content[0].text, moon)
  assert.equal(types(entries, 'assistant/message')[0].data.message.content[0].text,
    `说明\n\n\`\`\`${visualizeFence}\n${moon}\n\`\`\`\n\n中间\n\n\`\`\`${visualizeFence}\n${wide}\n\`\`\`\n\n${examples}\n\n${invalid}`)
})

test('识别紧跟 Markdown 引用段落或列表的独立 Visualize 行', () => {
  const reference = 'visualize{"path":"/work/example.html"}'
  for (const paragraph of ['> 摘要', '- 摘要']) {
    const entries = projectCodexTurns([turn('visualize', [{ id: 'reply', type: 'agentMessage', text: `${paragraph}\n${reference}` }])])
    assert.equal(types(entries, 'assistant/message')[0].data.message.content[0].text,
      `${paragraph}\n\n\`\`\`${visualizeFence}\n${reference}\n\`\`\``)
  }
})

test('与取消记录同 ID 的未完成命令保留原生命令，只补充取消结果', () => {
  const call = { id: 'shell', name: 'exec_command', input: '{"cmd":"pwd"}', output: 'Wall time: 0.02 seconds\naborted by user', completedAtMs: 101 }
  const finished = { ...call, id: 'finished' }
  const turns = [{ id: 'turn', status: 'interrupted', items: [
    { id: 'shell', type: 'commandExecution', command: 'pwd', cwd: '/workspace', status: 'inProgress' },
    { id: 'finished', type: 'commandExecution', command: 'true', cwd: '/workspace', status: 'completed', aggregatedOutput: 'native result' },
  ] }]
  const entries = projectCodexTurns(turns, { cancelledToolCalls: new Map([['turn', [call, finished]]]) })
  const results = entries.filter(({ event }) => event.type === 'tool/result')
  assert.deepEqual(results.map(({ event }) => event.data.message.id), ['shell', 'finished'])
  assert.match(results[0].event.data.message.content[0].text, /aborted by user/)
  assert.equal(results[0].event.data.message.isError, true)
  assert.match(results[1].event.data.message.content[0].text, /native result/)
  assert.equal(JSON.parse(entries.find(({ event }) => event.type === 'tool/call').event.data.arguments).command, 'pwd')
})
