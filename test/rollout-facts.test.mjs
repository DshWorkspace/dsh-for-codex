import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { createRolloutFacts } from '../src/host/rollout-facts.mjs'

test('分叉来源只读当前线程的原生元数据，历史替换后撤回', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'fork-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const facts = createRolloutFacts(path, t.signal, 'child')
  const meta = (id, forked_from_id) => JSON.stringify({ type: 'session_meta', payload: { id, forked_from_id } }) + '\n'
  await writeFile(path, meta('child', 'parent') + meta('parent', 'root'))
  assert.equal((await facts.read()).forkedFromId, 'parent')
  await writeFile(path, meta('child'))
  assert.deepEqual(await facts.read({ changesOnly: true }), { forkedFromId: null })
})

test('分页回退按同一会话的日志边界保留用量，连续回退、续聊和重开不混入已删除轮次', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'usage-revert-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const active = join(dir, 'sessions', '2026', '12', '25')
  const archived = join(dir, 'archived_sessions')
  await mkdir(active, { recursive: true })
  await mkdir(archived)
  const id = '019af000-0000-7000-8000-000000000001'
  const second = '019af000-0000-7000-8000-000000000002'
  const third = '019af000-0000-7000-8000-000000000003'
  const original = join(archived, `rollout-2026-12-24T20-00-00-${id}.jsonl`)
  const revised = join(active, `rollout-2026-12-25T01-00-00-${id}_${second}.jsonl`)
  const current = join(active, `rollout-2026-12-25T02-00-00-${id}_${third}.jsonl`)
  const row = (ordinal, type, payload) => JSON.stringify({ ordinal, type, payload }) + '\n'
  const meta = (ordinal, thread_id, prefix) => row(ordinal, 'session_meta', { id, history_mode: 'paginated',
    history_base: { thread_id, end_ordinal_exclusive: ordinal, end_byte_offset: Buffer.byteLength(prefix) } })
  const tokens = n => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: 0, total_tokens: n })
  const round = (i, turn_id, amount, total) =>
    row(i, 'event_msg', { type: 'task_started', turn_id })
    + row(i + 1, 'response_item', { type: 'message', role: 'user', content: turn_id })
    + row(i + 2, 'token_usage_record', { turn_id, response_id: turn_id, usage: tokens(amount),
      turn_token_usage: tokens(amount), thread_token_usage: tokens(total) })
    + row(i + 3, 'event_msg', { type: 'task_complete', turn_id, duration_ms: amount })
  const kept = row(0, 'session_meta', { id, history_mode: 'paginated' }) + round(1, '保留', 30, 30)
  await writeFile(original + '.zst', zstdCompressSync(kept + round(5, '撤销', 100, 130)))
  const facts = createRolloutFacts(original, t.signal, id, undefined, true)
  const before = await facts.read()
  assert.equal(before.tokenUsage.totalTokens, 130)
  const first = meta(5, id, kept)
  await writeFile(revised, first)
  const back = await facts.read({ path: revised, changesOnly: true })
  assert.equal(back.tokenUsage?.totalTokens, 30)
  assert.deepEqual(back.turnStats, { 撤销: null })
  assert.equal(back.turnModelCalls.撤销, null)
  assert.equal(back.turnModelCalls.保留[0].usage.uncachedInputTokens, 30)
  const added = round(6, '续聊', 20, 50)
  await appendFile(revised, added + round(10, '再撤销', 10, 60))
  const next = await facts.read({ path: revised, changesOnly: true })
  assert.deepEqual(Object.keys(next.turnStats), ['续聊', '再撤销'])
  assert.equal(next.tokenUsage.totalTokens, 60)
  await writeFile(current, meta(10, second, first + added) + round(11, '新消息', 7, 57))
  const final = await facts.read({ path: current })
  assert.deepEqual(Object.keys(final.turnStats), ['保留', '续聊', '新消息'])
  assert.deepEqual(Object.values(final.turnStats).map(turn => turn.durationMs), [30, 20, 7])
  assert.equal(final.tokenUsage.totalTokens, 57)
  assert.equal(final.turnContexts.新消息.turn, 3)
  assert.equal(await facts.read({ path: current }), null)
  assert.deepEqual(await createRolloutFacts(current, t.signal, id, undefined, true).read(), final)
})

test('回退不读取分支父会话，旧段归属或截点不符时仍展示当前段', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'usage-owner-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const id = '019af000-0000-7000-8000-000000000001'
  const parent = '019af000-0000-7000-8000-000000000002'
  const replacement = '019af000-0000-7000-8000-000000000003'
  const file = name => join(dir, `rollout-2026-12-25T00-00-00-${name}.jsonl`)
  const meta = (id, history_base) => JSON.stringify({ type: 'session_meta', payload: { id, history_base } }) + '\n'
  const event = (ordinal, type, turn_id) => JSON.stringify({ ordinal, type: 'event_msg', payload: { type, turn_id, duration_ms: 100 } }) + '\n'
  const previous = event(1, 'task_started', 'old') + event(2, 'task_complete', 'old')
  const current = event(4, 'task_started', 'new') + event(5, 'task_complete', 'new')
  const end = Buffer.byteLength(meta(id) + previous)
  const read = async (thread_id, bytes = end) => {
    const path = file(`${id}_${replacement}`)
    await writeFile(path, meta(id, { thread_id, end_byte_offset: bytes, end_ordinal_exclusive: 3 }) + current)
    const facts = await createRolloutFacts(path, t.signal, id).read()
    assert.deepEqual(facts.turnStats, { new: { durationMs: 100 } })
  }
  await writeFile(file(parent), meta(parent) + previous)
  await read(parent)
  await read(id)
  await writeFile(file(id), meta(parent) + previous)
  await read(id)
  await writeFile(file(id), meta(id) + previous)
  await read(id, end + 1)
  const deleted = event(3, 'task_started', 'deleted') + event(4, 'task_complete', 'deleted')
  await appendFile(file(id), deleted)
  await read(id, end + Buffer.byteLength(deleted))
})

test('超长图片行跨块和跨次读取时只提交完整行，字节位置包含多字节字符', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'long-image-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const images = new Map()
  const facts = createRolloutFacts(path, t.signal, 'thread', images)
  const start = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: '图' } }) + '\n'
  const image = (id, result) => Buffer.from(JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', turn_id: '图', item: { type: 'Extension', kind: 'image_gen.generation',
      status: 'completed', id, result },
  } }) + '\n')
  const a = image('a', 'A'.repeat(4 * 1024 * 1024))
  const b = image('b', 'B')
  const split = a.indexOf('图') + 1
  await writeFile(path, Buffer.concat([Buffer.from(start), a.subarray(0, split)]))
  await facts.read()
  await appendFile(path, a.subarray(split, -1))
  await facts.read()
  assert.equal(images.size, 0)
  await appendFile(path, Buffer.concat([a.subarray(-1), b]))
  const refs = (await facts.read()).turnImageViews['图']
  let offset = Buffer.byteLength(start)
  for (const [id, row] of [['a', a], ['b', b]]) {
    assert.deepEqual(images.get(refs[id]), { path, start: offset, end: offset + row.length - 2, itemId: id, turnId: '图' })
    offset += row.length
  }
})

test('Agent 通信按原生 ID 和轮次补录，重复、迟到和回退不暴露密文或其他工具的参数', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'agent-messages-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const facts = createRolloutFacts(path, t.signal, 'thread')
  const row = (type, payload) => JSON.stringify({ timestamp: new Date(1010).toISOString(), type, payload }) + '\n'
  const start = turn_id => row('event_msg', { type: 'task_started', turn_id })
  const message = (id, kind, text) => row('response_item', {
    type: 'agent_message', id, author: '/root/review', recipient: '/root',
    internal_chat_message_metadata_passthrough: { turn_id: 'a' },
    content: [{ type: 'input_text', text: 'Message Type: ' + kind + '\nTask name: /root\nSender: /root/review\nPayload:\n' + (text ?? '') },
      ...(!text ? [{ type: 'encrypted_content', encrypted_content: '密文' }] : [])],
  })
  const send = (call_id, name, message, namespace = 'collaboration') => row('response_item', {
    type: 'function_call', namespace, name, call_id, arguments: JSON.stringify({ target: 'review', message, extra: '私有字段' }),
  })
  const read = () => facts.read({ changesOnly: true })
  const task = message('task', 'NEW_TASK')
  await writeFile(path, start('a') + task + task + message('notice', 'MESSAGE') +
    send('send', 'send_message', 'gAAAASecret_123==') + send('other', 'send_message', '无关工具', 'mcp') +
    send('follow', 'followup_task', '继续检查') + start('b'))
  const first = await read()
  assert.doesNotMatch(JSON.stringify(first), /密文|gAAAA|私有字段|无关工具/)
  const { received, sent } = first.turnAgentMessages.a
  assert.deepEqual(Object.keys(received), ['task', 'notice'])
  assert.deepEqual(received.task, { id: 'task', author: '/root/review', kind: 'NEW_TASK', text: '', encrypted: true, completedAtMs: 1010 })
  assert.deepEqual(sent, { send: { tool: 'sendMessage', encrypted: true }, follow: { tool: 'followupTask', text: '继续检查' } })
  await appendFile(path, message('result', 'FINAL_ANSWER', '完成\nPayload:\n原文') + send('next', 'send_message', '另一轮'))
  const late = (await read()).turnAgentMessages
  assert.equal(late.a.received.result.text, '完成\nPayload:\n原文')
  assert.equal(late.a.received.result.kind, 'FINAL_ANSWER')
  assert.equal(late.b.sent.next.text, '另一轮')
  assert.equal(received.result, undefined)
  await appendFile(path, row('event_msg', { type: 'thread_rolled_back', num_turns: 1 }))
  assert.deepEqual((await read()).turnAgentMessages, { b: null })
  await writeFile(path, start('c'))
  assert.deepEqual((await read()).turnAgentMessages, { a: null })
})

test('上下文订阅按请求前的输入留存分类，重复回执、压缩和回退保持原生用量', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'context-calls-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const facts = createRolloutFacts(path, t.signal, 'thread', undefined, true)
  const line = (type, payload) => JSON.stringify({ timestamp: new Date(1000).toISOString(), type, payload }) + '\n'
  const event = (type, fields) => line('event_msg', { type, ...fields })
  const item = payload => line('response_item', payload)
  const usage = response_id => line('token_usage_record', { turn_id: 'a', response_id, usage: {
    input_tokens: 500, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10,
  } })
  const user = { type: 'message', role: 'user', id: 'u', content: [{ type: 'input_text', text: '问题' }] }
  const tools = { type: 'additional_tools', tools: [{ name: 'read', description: '私有定义' }] }
  const reply = id => item({ type: 'message', role: 'assistant', id, content: '已完成' })
  await writeFile(path, event('task_started', { turn_id: 'a' }) + item(user) + item(tools)
    + item({ type: 'message', role: 'developer', content: '私有指令' })
    + reply('note') + item({ type: 'function_call', name: 'read', arguments: '{}', call_id: 'c' }) + usage('r1'))
  const first = await facts.read()
  const call = first.turnModelCalls.a[0]
  assert.equal(call.time, 1000)
  assert.equal(call.context.assistant, 0)
  assert.equal(call.context.user, estimateMessage({ role: 'user', content: [{ type: 'text', text: '问题' }] }))
  assert.equal(call.context.tools, estimateToolsTokens(tools))
  assert.equal(call.context.system, first.contextBreakdown.systemTokens)
  assert.ok(first.contextComposition.assistant > first.contextComposition.assistantCallTokens)
  assert.doesNotMatch(JSON.stringify(first), /私有|已完成|问题/)
  const plain = await createRolloutFacts(path, t.signal, 'thread').read()
  assert.equal(plain.turnContexts, undefined)
  assert.equal(plain.contextComposition, undefined)
  assert.equal(plain.turnModelCalls.a[0].context, undefined)
  assert.deepEqual(plain.contextBreakdown, first.contextBreakdown)

  const read = () => facts.read({ changesOnly: true })
  await appendFile(path, item({ type: 'function_call_output', call_id: 'c', output: '返回值' })
    + reply('answer') + usage('r1') + usage('r2'))
  const second = await read()
  assert.equal(second.turnModelCalls.a.length, 1)
  assert.equal(second.turnModelCalls.a[0].context.assistant, first.contextComposition.assistant)
  assert.ok(second.turnModelCalls.a[0].context.tool > 0)
  assert.equal(second.turnContexts, undefined)
  const late = { ...user, id: 'other' }
  await appendFile(path, event('task_started', { turn_id: 'b' }) + item(late)
    + event('item_completed', { turn_id: 'b', item: { type: 'UserMessage', id: 'chat-u', content: [{ type: 'text', text: '问题' }] } })
    + line('compacted', { replacement_history: [user, late, { type: 'compaction', encrypted_content: 'x'.repeat(121) }] }))
  const compact = await read()
  assert.equal(compact.contextComposition.inject, 11)
  assert.equal(compact.contextComposition.tool, 0)
  assert.deepEqual(compact.turnContexts.b, { turn: 2, compactions: [{ time: 1000, after: 0, retained: ['u', 'chat-u'] }] })
  await appendFile(path, event('thread_rolled_back', { num_turns: 1 }))
  const back = await read()
  assert.deepEqual(back.contextComposition, second.contextComposition)
  assert.deepEqual(back.turnContexts, { b: null })
})

test('模型响应以原生 ID 去重，嵌套执行按外层请求闭合，只补发变化后缀', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'model-calls-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const facts = createRolloutFacts(path, AbortSignal.timeout(5000), 'thread')
  const line = (type, payload, time = 0) => JSON.stringify({ type, payload, timestamp: new Date(time).toISOString() }) + '\n'
  const start = turn_id => line('event_msg', { type: 'task_started', turn_id })
  const usage = (turn_id, response_id, reasoning_output_tokens) =>
    line('token_usage_record', { turn_id, response_id, usage: { reasoning_output_tokens } })
  const message = id => line('response_item', { type: 'message', role: 'assistant', id, content: '文字' })
  const request = (call_id, time) => line('response_item', { type: 'custom_tool_call', name: 'exec',
    call_id, input: 'text(await tools.exec_command({cmd:"pwd"}))' }, time)
  const result = (call_id, time) => line('response_item', { type: 'custom_tool_call_output', call_id, output: 'done' }, time)
  async function append(text) {
    await appendFile(path, text)
    return (await facts.read({ changesOnly: true }))?.turnModelCalls
  }

  const initial = await append(start('a') + message('note') + request('one', 10) + usage('a', 'r1', 0))
  assert.deepEqual(initial.a, [{ index: 0, messageId: 'note', tools: [{ id: 'one', start: 10 }], reasoningTokens: 0 }])
  assert.equal(await append(usage('a', 'r1', 0)), undefined)
  assert.deepEqual((await append(result('one', 35))).a[0].tools, [{ id: 'one', start: 10, end: 35 }])
  assert.equal(initial.a[0].tools[0].end, undefined)
  const later = await append(request('two', 40) + result('two', 50) + usage('a', 'r2', 12)
    + line('response_item', { type: 'reasoning', id: 'hidden' }) + message('answer') + usage('a', 'r3'))
  assert.deepEqual(later.a, [{ index: 1, tools: [{ id: 'two', start: 40, end: 50 }], reasoningTokens: 12 },
    { index: 2, messageId: 'answer' }])
  const next = await append(start('b') + line('response_item', { type: 'function_call', call_id: 'direct', name: 'sleep' })
    + usage('b', 'r4', 0))
  assert.deepEqual(next, { b: [{ index: 0, tools: [{ id: 'direct' }], reasoningTokens: 0 }] })
  const back = await append(line('event_msg', { type: 'thread_rolled_back', num_turns: 1 }))
  assert.equal(back.b, null)
  assert.equal(back.a.length, 3)
  await writeFile(path, start('a') + message('replacement') + usage('a', 'r5', 8))
  assert.deepEqual((await facts.read()).turnModelCalls, { a: [{ index: 0, messageId: 'replacement', reasoningTokens: 8 }] })
})

test('恢复自动目标轮次的输入，并去重桌面端已经记录的目标消息', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'goal-facts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const event = (type, payload) => JSON.stringify({
    type: 'event_msg', timestamp: '2026-11-22T18:45:12.005Z', payload: { type, ...payload },
  }) + '\n'
  const goal = (objective, createdAt) => event('thread_goal_updated', {
    threadId: 'thread', goal: { objective, createdAt, status: 'active' },
  })
  const start = (turn_id, turn_trigger) => event('task_started', { turn_id, turn_attribution: { turn_trigger } })
  await writeFile(path, goal('CLI 目标', 100) + start('auto', 'goal')
    + goal('CLI 目标', 100) + start('continuation', 'goal')
    + start('desktop', 'composer') + goal('桌面目标', 200)
    + event('item_completed', { turn_id: 'desktop', item: { type: 'UserMessage', id: 'goal-message',
      content: [{ type: 'text', text: '/goal 桌面目标\n' }] } })
    + start('desktop-continuation', 'goal'))
  const facts = createRolloutFacts(path, AbortSignal.timeout(5000), 'thread')
  assert.deepEqual((await facts.read()).goalInputs, {
    auto: { objective: 'CLI 目标', time: Date.parse('2026-11-22T18:45:12.005Z') },
    desktop: { objective: '桌面目标', time: Date.parse('2026-11-22T18:45:12.005Z'), messageId: 'goal-message' },
  })
  await appendFile(path, event('thread_rolled_back', { num_turns: 4 }))
  assert.deepEqual((await facts.read()).goalInputs, {})
})

test('从真实的目标工具回执恢复桌面端清除后的达成时间', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'goal-completion-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const goal = { threadId: 'thread', objective: '写一段短文', createdAt: 100 }
  const output = [{ type: 'input_text', text: JSON.stringify({
    goal: { ...goal, status: 'complete', timeUsedSeconds: 18 }, remainingTokens: null,
    completionBudgetReport: 'Goal achieved.',
  }) }]
  await writeFile(path, line('event_msg', { type: 'task_started', turn_id: 'finish' })
    + line('event_msg', { type: 'thread_goal_updated', threadId: 'thread', goal: { ...goal, status: 'active' } })
    + line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.update_goal({status: "complete"}))', call_id: 'goal' })
    + line('response_item', { type: 'custom_tool_call_output', call_id: 'goal', output })
    + line('event_msg', { type: 'thread_goal_cleared', threadId: 'thread' })
    + line('event_msg', { type: 'task_started', turn_id: 'other' })
    + line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(fakeOutput)', call_id: 'other' })
    + line('response_item', { type: 'custom_tool_call_output', call_id: 'other', output }))
  const facts = createRolloutFacts(path, AbortSignal.timeout(5000), 'thread')
  assert.deepEqual((await facts.read()).goalCompletions, { finish: { timeUsedSeconds: 18 } })
})

test('历史中的整行 /goal 随该轮确认的原生目标创建结果标记', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'goal-compose-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  await writeFile(path, line('event_msg', { type: 'task_started', turn_id: 'old' })
    + line('event_msg', { type: 'item_completed', turn_id: 'old', item: { type: 'UserMessage', id: 'input',
      content: [{ type: 'text', text: '/goal 原始说明' }] } })
    + line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.create_goal({objective:"分解目标"}))', call_id: 'goal' })
    + line('response_item', { type: 'custom_tool_call_output', call_id: 'goal', output: [{ type: 'input_text',
      text: JSON.stringify({ goal: { threadId: 'thread', status: 'active', objective: '分解目标', createdAt: 100 } }) }] }))
  const facts = createRolloutFacts(path, AbortSignal.timeout(5000), 'thread')
  assert.deepEqual((await facts.read()).goalInputs, { old: { messageId: 'input', objective: '原始说明' } })
})

test('计划模式和速度采用当前线程的设置检查点，旧轮次和父会话不能覆盖它', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'plan-mode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const settings = (thread_id, mode, service_tier) => line('event_msg', { type: 'thread_settings_applied', thread_id,
    thread_settings: { collaboration_mode: { mode }, service_tier } })
  await writeFile(path, line('turn_context', { collaboration_mode: { mode: 'default' } }))
  const facts = createRolloutFacts(path, new AbortController().signal, 'child')
  assert.equal((await facts.read()).planMode, 'default')
  await appendFile(path, settings('child', 'plan', 'priority') + settings('parent', 'default', 'ultrafast')
    + line('turn_context', { collaboration_mode: { mode: 'default' } }))
  assert.partialDeepStrictEqual(await facts.read(), { planMode: 'plan', serviceTier: 'priority' })
  await appendFile(path, settings('child', 'default', null))
  assert.partialDeepStrictEqual(await facts.read({ changesOnly: true }), { planMode: 'default', serviceTier: 'default' })
})

test('本轮权限按原生轮次记录提供，和后续轮次设置独立更新', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'turn-permission-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const start = turn_id => line('event_msg', { type: 'task_started', turn_id })
  const policy = (id, type) => ({ active_permission_profile: { id }, sandbox_policy: { type }, approval_policy: 'on-request' })
  const context = (turn_id, settings) => line('turn_context', { turn_id, ...settings })
  const work = policy(':workspace', 'workspace-write')
  const readOnly = policy(':read-only', 'read-only')
  const selected = line('event_msg', { type: 'thread_settings_applied', thread_id: 'thread', thread_settings: readOnly })
  await writeFile(path, start('first') + context('first', work) + selected)
  const reader = createRolloutFacts(path, new AbortController().signal, 'thread')
  const first = await reader.read()
  assert.equal(first.permission.profileId, ':read-only')
  assert.deepEqual(first.turnPermission, { turnId: 'first', permission: {
    profileId: ':workspace', sandbox: 'workspace-write', approvalPolicy: 'on-request', source: 'saved',
  } })

  await appendFile(path, start('second') + context('first', work))
  assert.equal((await reader.read()).turnPermission, undefined)
  await appendFile(path, context('second', readOnly))
  assert.equal((await reader.read()).turnPermission?.permission.profileId, ':read-only')
})

test('只投影已确认的结构化计划，跟随追加并回放 Codex 回退', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'facts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const event = (type, payload = {}) => line('event_msg', { type, ...payload })
  const call = (call_id, step) => line('response_item', {
    type: 'function_call', name: 'update_plan', call_id, arguments: JSON.stringify({ plan: [{ step, status: 'in_progress' }] }),
  })
  const result = (call_id, output) => line('response_item', { type: 'function_call_output', call_id, output })
  await writeFile(path, event('task_started') + call('first', '原计划') + result('first', 'Plan updated'))
  const reader = createRolloutFacts(path, new AbortController().signal)
  const first = await reader.read()
  assert.deepEqual(first.todos, [{ content: '原计划', status: 'in_progress' }])
  assert.equal(await reader.read(), null)

  const accepted = result('next', 'Plan updated')
  await appendFile(path, event('task_started') + call('failed', '应忽略') + result('failed', 'not allowed') + call('next', '新计划') + accepted.slice(0, -4))
  assert.equal(await reader.read(), null)
  await appendFile(path, accepted.slice(-4))
  assert.deepEqual((await reader.read()).todos, [{ content: '新计划', status: 'in_progress' }])
  await appendFile(path, event('thread_rolled_back', { num_turns: 1 }))
  assert.deepEqual(await reader.read(), first)
})

test('上下文表采用原生上次上下文总量和窗口容量', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'context-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const frame = info => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info } }) + '\n'
  await writeFile(path, frame({
    last_token_usage: { input_tokens: 3000, total_tokens: 3500 },
    total_token_usage: { input_tokens: 90000 }, model_context_window: 10000,
  }))
  const reader = createRolloutFacts(path, new AbortController().signal)
  assert.deepEqual((await reader.read()).contextPressure, { pressureTokens: 3500, contextWindow: 10000 })
  await appendFile(path, frame(null))
  assert.equal(await reader.read(), null)
  await appendFile(path, frame({ last_token_usage: { total_tokens: 5000 }, model_context_window: 20000 }))
  assert.deepEqual((await reader.read()).contextPressure, { pressureTokens: 5000, contextWindow: 20000 })
})

test('上下文按当前窗口的指令、工具定义和消息估算，压缩后替换旧内容，回退恢复旧窗口', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'context-window-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const item = payload => line('response_item', payload)
  const event = (type, fields) => line('event_msg', { type, ...fields })
  const usage = total_tokens => event('token_count', { info: {
    last_token_usage: { total_tokens }, model_context_window: 10000,
  } })
  const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] })
  const price = (role, text) => estimateMessage({ role, content: [{ type: 'text', text }] })
  const tools = { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'read' }] }
  const ask = message('user', '读取文件')
  ask.content.push({ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(20000) })
  await writeFile(path, line('session_meta', { base_instructions: { text: '基础指令' } })
    + event('task_started', { turn_id: 'a' }) + item(tools) + item(message('developer', '基础指令'))
    + item(ask) + event('item_completed', { item: { type: 'UserMessage', content: ask.content } })
    + item({ type: 'custom_tool_call', call_id: 'c', name: 'exec', input: 'read()' })
    + item({ type: 'custom_tool_call_output', call_id: 'c', output: [{ type: 'input_text', text: '文件内容' }] })
    + usage(2000))
  const facts = createRolloutFacts(path, t.signal)
  const read = () => facts.read({ changesOnly: true })
  const first = await read()
  const call = estimateMessage({ role: 'assistant', content: [{ type: 'tool-call', name: 'exec', arguments: 'read()' }] })
  assert.deepEqual(first.contextBreakdown, {
    systemTokens: price('system', '基础指令'), toolsTokens: estimateToolsTokens(tools),
    messageTokens: price('user', '读取文件') + call + price('tool', '文件内容'),
  })
  await appendFile(path, usage(2000))
  assert.equal(await read(), null)

  const added = { type: 'additional_tools', tools: [{ name: 'edit' }] }
  await appendFile(path, event('task_started', { turn_id: 'b' }) + item(added)
    + item(message('assistant', '已读')) + usage(2100))
  assert.deepEqual((await read()).contextBreakdown, {
    ...first.contextBreakdown, toolsTokens: first.contextBreakdown.toolsTokens + estimateToolsTokens(added),
    messageTokens: first.contextBreakdown.messageTokens + price('assistant', '已读'),
  })

  const compacted = line('compacted', { replacement_history: [
    tools, message('developer', '压缩后指令'), message('user', '保留的消息'),
    { type: 'compaction', encrypted_content: 'a'.repeat(1201) },
  ] })
  await appendFile(path, compacted + usage(420))
  const compressed = await read()
  assert.deepEqual(compressed.contextPressure, { pressureTokens: 420, contextWindow: 10000 })
  assert.deepEqual(compressed.contextBreakdown, {
    systemTokens: price('system', '压缩后指令'), toolsTokens: estimateToolsTokens(tools),
    messageTokens: price('user', '保留的消息') + 101,
  })
  assert.deepEqual(await createRolloutFacts(path, t.signal).read(), compressed)
  await appendFile(path, item({ type: 'function_call_output', call_id: 'f', output: '新结果' }) + usage(500))
  assert.deepEqual((await read()).contextBreakdown, {
    ...compressed.contextBreakdown, messageTokens: compressed.contextBreakdown.messageTokens + price('tool', '新结果'),
  })
  await appendFile(path, line('compacted', { message: '只有摘要' }) + usage(250))
  assert.deepEqual(await read(), { contextPressure: { pressureTokens: 250, contextWindow: 10000 }, contextBreakdown: null })
  await appendFile(path, event('thread_rolled_back', { num_turns: 1 }))
  assert.deepEqual(await read(), first)
  await writeFile(path, item(message('developer', '旧指令')) + item(ask) + usage(300))
  assert.deepEqual(await read(), { contextPressure: { pressureTokens: 300, contextWindow: 10000 }, contextBreakdown: null })
})

test('累计用量按轮拆分，重复快照、迟到计时和回退只推送变化的轮次', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'usage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const event = (type, fields) => JSON.stringify({ type: 'event_msg', payload: { type, ...fields } }) + '\n'
  const usage = (input, read, write, output, reasoning) => ({
    input_tokens: input, cached_input_tokens: read, cache_write_input_tokens: write,
    output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
  })
  const tokens = (total, last = total) => event('token_count', { info: {
    total_token_usage: total, last_token_usage: last, model_context_window: 8000,
  } })
  const first = tokens(usage(100, 60, 10, 25, 7))
  const next = tokens(usage(300, 210, 20, 60, 17), usage(200, 150, 10, 35, 10))
  await writeFile(path, event('task_started', { turn_id: 'a' }) + first + first + next)
  const facts = createRolloutFacts(path, t.signal)
  const read = () => facts.read({ changesOnly: true })
  const total = { uncachedInputTokens: 70, cacheReadTokens: 210, cacheWriteTokens: 20,
    outputTokens: 60, reasoningTokens: 17, totalTokens: 360 }
  assert.deepEqual(await read(), {
    tokenUsage: total, contextPressure: { pressureTokens: 235, contextWindow: 8000 },
    turnStats: { a: { calls: 2, usage: total } },
  })
  await appendFile(path, event('task_started', { turn_id: 'b' }) + next + event('token_count', { info: null }))
  assert.equal(await read(), null)
  await appendFile(path, tokens(usage(550, 260, 20, 70, 20), usage(250, 50, 0, 10, 3)))
  const partial = await read()
  const second = { calls: 1, usage: { uncachedInputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 0,
    outputTokens: 10, reasoningTokens: 3, totalTokens: 260 } }
  assert.deepEqual(partial.turnStats, { b: second })
  assert.equal(partial.tokenUsage.totalTokens, 620)
  await appendFile(path, event('task_complete', { turn_id: 'a', duration_ms: 1500, time_to_first_token_ms: 0 }))
  assert.deepEqual(await read(), { turnStats: { a: { calls: 2, usage: total, durationMs: 1500, ttftMs: 0 } } })
  await appendFile(path, event('turn_aborted', { turn_id: 'b', duration_ms: 2100 }))
  assert.deepEqual(await read(), { turnStats: { b: { ...second, durationMs: 2100 } } })
  await appendFile(path, event('thread_rolled_back', { num_turns: 1 }))
  assert.deepEqual(await read(), {
    tokenUsage: total, contextPressure: { pressureTokens: 235, contextWindow: 8000 }, turnStats: { b: null },
  })
  await writeFile(path, event('task_started', { turn_id: 'other' }))
  assert.deepEqual(await read(), { tokenUsage: null, contextPressure: null, turnStats: { a: null } })
})

test('压缩历史沿用逐次和累计用量，续聊优先读取普通日志并继续增量更新', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'usage-zstd-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const row = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const start = turn_id => row('event_msg', { type: 'task_started', turn_id })
  const usage = { input_tokens: 120, cached_input_tokens: 70, output_tokens: 30, total_tokens: 150 }
  const first = start('a') + row('token_usage_record', {
    turn_id: 'a', response_id: 'response', usage, turn_token_usage: usage, thread_token_usage: usage,
  })
  const snapshot = total => row('event_msg', { type: 'token_count', info: { total_token_usage: total } })
  await writeFile(path + '.zst', zstdCompressSync(first))
  const facts = createRolloutFacts(path, t.signal)
  const read = () => facts.read({ changesOnly: true })
  const saved = await read()
  assert.equal(saved?.tokenUsage.totalTokens, 150)
  assert.equal(saved.turnStats.a.calls, 1)
  assert.equal(saved.turnModelCalls.a[0].usage.cacheReadTokens, 70)
  assert.deepEqual(await createRolloutFacts(path + '.zst', t.signal).read(), saved)
  assert.equal(await read(), null)
  assert.deepEqual(await readdir(dir), ['native.jsonl.zst'])

  // 同一文件重压后即使更大也不能从旧压缩位置续读。无轮次 ID 的早期日志只保留会话用量。
  await writeFile(path + '.zst', zstdCompressSync(snapshot(usage) + row('response_item', { type: 'message',
    role: 'user', content: [{ type: 'input_text', text: '旧版历史' }] })))
  const old = await read()
  assert.deepEqual(old.turnModelCalls, { a: null })
  assert.deepEqual(old.turnStats, { a: null })
  assert.deepEqual((await createRolloutFacts(path, t.signal).read()).tokenUsage, saved.tokenUsage)

  await writeFile(path, first + snapshot(usage) + start('b'))
  assert.equal((await read()).turnStats.a.calls, 1)
  await appendFile(path, snapshot({ ...usage, input_tokens: 200, total_tokens: 230 }))
  const delta = await read()
  assert.equal(delta.tokenUsage.totalTokens, 230)
  assert.deepEqual(Object.keys(delta.turnStats), ['b'])
  assert.equal(delta.turnStats.b.usage.totalTokens, 80)
})

test('截断的压缩日志不发布部分统计或留下图片引用，补全后可以重读', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'broken-zstd-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl.zst')
  const images = new Map()
  const facts = createRolloutFacts(path, t.signal, 'thread', images)
  const event = (type, fields) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'a', ...fields } }) + '\n'
  const log = zstdCompressSync(event('task_started') + event('token_count', { info: {
    total_token_usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 1 },
  } }) + event('item_completed', { item: {
    type: 'Extension', kind: 'image_gen.generation', status: 'completed', id: 'image', result: 'AA==',
  } }) + event('ignored', { text: 'x'.repeat(300_000) }) + event('task_complete', { duration_ms: 50 }))
  await writeFile(path, log.subarray(0, -1))
  assert.equal(await facts.read(), null)
  assert.equal(images.size, 0)
  assert.equal(await facts.read(), null)
  await appendFile(path, log.subarray(-1))
  const restored = await facts.read()
  assert.equal(restored?.tokenUsage.totalTokens, 11)
  assert.equal(restored.turnStats.a.durationMs, 50)
  assert.equal(images.size, 1)
})

test('读取文件状态期间取消 rollout 扫描会安全结束', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'facts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  await writeFile(path, JSON.stringify({ type: 'event_msg', payload: {
    type: 'plan_update', plan: [{ step: '正在运行', status: 'in_progress' }],
  } }) + '\n')

  const abort = new AbortController()
  const file = await open(path, 'r')
  const prototype = Object.getPrototypeOf(file)
  const { stat } = prototype
  await file.close()
  t.mock.method(prototype, 'stat', async function (...args) {
    const info = await stat.apply(this, args)
    abort.abort()
    return info
  })

  const reader = createRolloutFacts(path, abort.signal)
  assert.equal(await reader.read(), null)
  // 等待读流可能延后触发的 error 事件，由测试运行器捕获未处理异常。
  await setImmediate()
})

test('从原生记录回放已取消的工具调用，并沿原轮次回退', async t => {
  const target = await mkdtemp(join(process.cwd(), '.runtime', 'cancelled-tool-'))
  t.after(() => rm(target, { recursive: true, force: true }))
  const path = join(target, 'rollout.jsonl')
  const signal = new AbortController().signal
  const input = 'const r=await tools.exec_command({cmd:"pwd",sandbox_permissions:"require_escalated"});text(r);'
  const line = (type, payload, timestamp) => JSON.stringify({ type, payload, timestamp }) + '\n'
  const rows = [
    line('event_msg', { type: 'task_started', turn_id: 'turn-a' }),
    line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'successful', input: 'other' }),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'successful', output: 'completed' }),
    line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'cancelled', input }, '2026-11-22T12:48:46.681Z'),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'cancelled', output: 'aborted by user after 8.9s' }, '2026-11-22T12:48:55.616Z'),
  ]
  await writeFile(path, rows.slice(0, -1).join(''))
  const facts = createRolloutFacts(path, signal)
  assert.equal(await facts.read(), null)
  await appendFile(path, rows.at(-1))
  assert.deepEqual((await facts.read()).cancelledToolCalls, [
    { turnId: 'turn-a', id: 'cancelled', name: 'exec', input, output: 'aborted by user after 8.9s',
      startedAtMs: Date.parse('2026-11-22T12:48:46.681Z'), completedAtMs: Date.parse('2026-11-22T12:48:55.616Z') },
  ])
  assert.equal(await facts.read(), null)
  const directInput = JSON.stringify({ cmd: 'pwd' })
  const directOutput = 'Wall time: 0.02 seconds\naborted by user'
  await appendFile(path, line('response_item', { type: 'function_call', name: 'exec_command', call_id: 'direct', arguments: directInput })
    + line('response_item', { type: 'function_call_output', call_id: 'direct', output: directOutput }))
  const direct = (await facts.read()).cancelledToolCalls.find(call => call.id === 'direct')
  assert.deepEqual({ turnId: direct?.turnId, input: direct?.input, output: direct?.output }, { turnId: 'turn-a', input: directInput, output: directOutput })
  await appendFile(path, line('event_msg', { type: 'thread_rolled_back', num_turns: 1 }))
  assert.deepEqual((await facts.read()).cancelledToolCalls, [])
})

test('保留每个已保存轮次自己的工作目录，回退时丢弃已删除轮次的目录', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'facts-cwd-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const event = (type, payload) => line('event_msg', { type, ...payload })
  await writeFile(path, event('task_started', { turn_id: 'first' }) + line('turn_context', { cwd: '/initial checkout' })
    + event('task_started', { turn_id: 'second' }) + line('turn_context', { turn_id: 'first', cwd: '/main repo' })
    + line('turn_context', { cwd: '/other checkout' }))
  const facts = createRolloutFacts(path, new AbortController().signal)
  assert.deepEqual((await facts.read()).turnWorkingDirectories, { first: '/main repo', second: '/other checkout' })
  await appendFile(path, event('thread_rolled_back', { num_turns: 1 }))
  assert.deepEqual((await facts.read()).turnWorkingDirectories, { first: '/main repo' })
})

test('一万轮历史后的目录增量只包含新增、更正和回退的轮次', async t => {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'facts-cwd-delta-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'native.jsonl')
  const cwd = '/workspace/checkout-tree'
  const record = (type, payload) => JSON.stringify({ type, payload }) + '\n'
  const context = (turn_id, directory) => record('turn_context', { turn_id, cwd: directory })
  const turn = id => record('event_msg', { type: 'task_started', turn_id: id }) + context(id, cwd)
  await writeFile(path, Array.from({ length: 10_000 }, (_, index) => turn(`turn-${index}`)).join(''))
  const facts = createRolloutFacts(path, t.signal)
  const read = () => facts.read({ changesOnly: true })
  assert.equal(Object.keys((await read()).turnWorkingDirectories).length, 10_000)

  await appendFile(path, turn('new-turn'))
  const added = await read()
  const bytes = Buffer.byteLength(`data: ${JSON.stringify({ type: 'rollout-facts', ...added })}\n\n`)
  assert.ok(bytes <= 128, `新增一轮的 SSE 帧为 ${bytes} 字节`)
  assert.deepEqual(added, { turnWorkingDirectories: { 'new-turn': cwd } })
  await appendFile(path, context('turn-1', '/corrected') + context('new-turn', cwd))
  assert.deepEqual(await read(), { turnWorkingDirectories: { 'turn-1': '/corrected' } })
  await appendFile(path, record('event_msg', { type: 'thread_rolled_back', num_turns: 1 }))
  assert.deepEqual(await read(), { turnWorkingDirectories: { 'new-turn': null } })
})
