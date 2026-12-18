import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createRolloutFacts } from '../src/host/rollout-facts.mjs'
import { equivalentTokens, summarizeEfficiency } from '../src/client/native-chat/efficiency.js'

const line = (type, payload, ms = 0) => JSON.stringify({ type, payload, timestamp: new Date(ms).toISOString() }) + '\n'
const start = line('event_msg', { type: 'task_started', turn_id: 't' })
const usage = (response_id, input_tokens = 1000) => line('token_usage_record', {
  turn_id: 't', response_id, usage: { input_tokens, cached_input_tokens: 700, cache_write_input_tokens: 50,
    output_tokens: 100, reasoning_output_tokens: 64 },
})
const exec = (call_id, input, time) => line('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input }, time)
const result = (call_id, output, time) => line('response_item', { type: 'custom_tool_call_output', call_id, output }, time)

async function openRollout(t) {
  const dir = await mkdtemp(join(process.cwd(), '.runtime', 'efficiency-'))
  t.after(() => rm(dir, { recursive: true }))
  const path = join(dir, 'session.jsonl')
  const reader = createRolloutFacts(path, t.signal)
  return async (text, full = false) => {
    await appendFile(path, text)
    const changes = await reader.read({ changesOnly: true })
    return full ? changes : changes?.turnModelCalls?.t
  }
}

test('轮次环境与调用档位从本轮取值，按条目 ID 配对迟到的推理和正文，回退清理', async t => {
  const append = await openRollout(t)
  const item = (type, id, fields) => line('response_item', { type, id, ...fields })
  const done = (type, id, start, end, tokens, delivery) => line('event_msg', {
    type: 'item_completed', turn_id: 't', item: { type, id, delivery, content: '不公开的正文' },
    started_at_ms: start, completed_at_ms: end, content_token_count: tokens,
  })
  const begin = line('event_msg', { type: 'task_started', turn_id: 't', collaboration_mode_kind: 'plan',
    turn_attribution: { turn_trigger: 'queue', initiating_agent_path: '/root/test' } })
  const context = line('turn_context', { turn_id: 't', cwd: '/checkout', model: 'default', effort: 'high',
    sandbox_policy: { type: 'workspace-write', writable_roots: ['不公开的目录'] },
    active_permission_profile: { id: ':workspace' }, approval_policy: 'on-request', approvals_reviewer: 'user' })
  const reply = item('message', 'msg', { role: 'assistant' })
  const update = item('configuration_update', undefined, { reasoning: { effort: 'xhigh' } })
  const first = await append(begin + context + done('Reasoning', 'a', 10, 20) + item('reasoning', 'a')
    + item('reasoning', 'b') + reply + update
    + line('token_usage_record', { turn_id: 't', model: 'actual', response_id: 'one' })
    + done('AgentMessage', 'notice', 20, 45, 99, 'async') + reply + usage('two'), true)
  assert.deepEqual(first.turnEnvironments.t, { trigger: 'queue', agentPath: '/root/test', mode: 'plan',
    model: 'default', effort: 'xhigh', sandbox: 'workspace-write', profileId: ':workspace',
    approvalPolicy: 'on-request', approvalsReviewer: 'user' })
  assert.deepEqual(first.turnWorkingDirectories, { t: '/checkout' })
  const [one, two] = first.turnModelCalls.t
  assert.deepEqual(one, { index: 0, model: 'actual', effort: 'high', messageId: 'msg',
    reasoningSpans: [{ startedAt: 10, endedAt: 20 }] })
  assert.equal(two.effort, 'xhigh')
  assert.equal(two.turnModel, 'default')
  assert.equal(two.contentTokens, undefined)
  assert.equal(two.messageId, undefined)
  const late = done('AgentMessage', 'msg', 30, 30, 0)
  const after = await append(line('event_msg', { type: 'task_started', turn_id: 'next' })
    + done('Reasoning', 'b', 15, 25) + late + late, true)
  assert.deepEqual(after.turnModelCalls.t[0], { ...one, contentTokens: 0, replySpans: [{ startedAt: 30, endedAt: 30 }],
    reasoningSpans: [{ startedAt: 10, endedAt: 20 }, { startedAt: 15, endedAt: 25 }] })
  assert.deepEqual(after.turnModelCalls.t[1], two)
  assert.doesNotMatch(JSON.stringify([first, after]), /不公开/)
  assert.equal(await append(late, true), null)
  const back = await append(line('event_msg', { type: 'thread_rolled_back', num_turns: 2 }), true)
  assert.deepEqual(back.turnEnvironments, { t: null })
  assert.equal(back.turnModelCalls.t, null)
})

test('缺失或倒置的区间留空，正文计数独立，异步回执不做回复计时', async t => {
  const append = await openRollout(t)
  const output = id => line('response_item', { id, type: 'message', role: 'assistant' })
  const receipt = (id, delivery) => line('event_msg', {
    type: 'item_completed', turn_id: 't', item: { id, type: 'AgentMessage', delivery },
    started_at_ms: 90, completed_at_ms: 50, content_token_count: 14,
  })
  const [first, second] = await append(start + receipt('text') + output('text')
    + line('response_item', { type: 'reasoning', id: 'r' })
    + line('event_msg', { type: 'item_completed', turn_id: 't', item: { type: 'Reasoning', id: 'r' }, started_at_ms: 1 })
    + usage('r1') + output('notice') + receipt('notice', 'async') + usage('r2'))
  assert.equal(first.replySpans, undefined)
  assert.equal(first.reasoningSpans, undefined)
  assert.equal(first.contentTokens, 14)
  assert.equal(second.contentTokens, undefined)
})

test('压缩响应只计一次，快照跨轮且允许迟到，缺失、跨请求和中断时不冒用新读数', async t => {
  const append = await openRollout(t)
  const compact = id => line('compacted', { compaction_response_id: id })
  const snapshot = (total_tokens, input_tokens = 0) => line('event_msg', { type: 'token_count',
    info: { last_token_usage: { total_tokens, input_tokens, output_tokens: 0 } } })
  const previous = line('event_msg', { type: 'task_started', turn_id: 'before' }) + snapshot(1200, 1150)
  const first = await append(previous + start + usage('compact', 1250) + compact('compact') + compact('compact'), true)
  assert.equal(first.turnStats.t.calls, 1)
  assert.deepEqual(first.turnModelCalls.t[0].compaction, { before: 1200 })
  const [updated] = await append(usage('compact') + snapshot(300))
  assert.deepEqual(updated.compaction, { before: 1200, after: 300 })
  assert.equal(updated.usage.uncachedInputTokens, 500)
  assert.equal(first.turnModelCalls.t[0].compaction.after, undefined)
  const calls = await append(usage('b') + compact('b') + usage('c') + snapshot(150)
    + usage('d') + compact('wrong') + snapshot(0) + usage('e') + compact('e') + snapshot(20)
    + usage('f') + compact('f') + line('event_msg', { type: 'turn_aborted', turn_id: 't' }) + snapshot(9))
  assert.deepEqual(calls.map(call => call.compaction), [
    { before: 300 }, undefined, undefined, { before: 0, after: 20 }, { before: 20 },
  ])
  assert.equal(calls[0].inputDelta, undefined)
  assert.equal(calls[1].inputDelta, undefined)
})

test('分支首轮不吸收继承用量，压缩时较旧的 token_count 不覆盖响应累计值', async t => {
  const append = await openRollout(t)
  const tokens = n => ({ input_tokens: n * 100, cached_input_tokens: n * 60, output_tokens: n * 10 })
  const response = (turn_id, response_id, turn, thread) => line('token_usage_record', {
    turn_id, response_id, usage: tokens(1), turn_token_usage: tokens(turn), thread_token_usage: tokens(thread),
  })
  const snapshot = n => line('event_msg', { type: 'token_count', info: {
    total_token_usage: tokens(n), last_token_usage: tokens(1), model_context_window: 10000,
  } })
  const first = await append(start + response('t', 'r1', 1, 11) + snapshot(11), true)
  assert.equal(first.turnStats.t.usage.totalTokens, 110)
  assert.equal(first.tokenUsage.totalTokens, 1210)
  assert.equal(first.turnStats.t.calls, 1)
  const second = response('t', 'r2', 2, 12)
  const update = await append(second + second + line('compacted', {}) + snapshot(11), true)
  assert.equal(update.turnStats.t.calls, 2)
  assert.equal(update.turnStats.t.usage.totalTokens, 220)
  assert.equal(update.tokenUsage.totalTokens, 1320)
  assert.equal(await append(snapshot(11), true), null)
  const next = await append(line('event_msg', { type: 'task_started', turn_id: 'next' })
    + snapshot(11) + response('next', 'r3', 1, 13) + snapshot(12), true)
  assert.equal(next.turnStats.next.calls, 1)
  assert.equal(next.turnStats.next.usage.totalTokens, 110)
  assert.equal(next.tokenUsage.totalTokens, 1430)
  const back = await append(line('event_msg', { type: 'thread_rolled_back', num_turns: 1 }), true)
  assert.equal(back.tokenUsage.totalTokens, 1320)
  assert.equal(back.turnStats.next, null)
})

test('逐次用量拆分后折算，响应去重，压缩或缺记录时不跨窗口求差', async t => {
  const append = await openRollout(t)
  const calls = await append(start + usage('one') + usage('one') + usage('two', 1250)
    + line('compacted', {}) + usage('three', 950)
    + line('token_usage_record', { turn_id: 't', response_id: 'legacy' }) + usage('four'))
  assert.deepEqual(calls[0].usage, { uncachedInputTokens: 250, cacheReadTokens: 700, cacheWriteTokens: 50, outputTokens: 100 })
  assert.equal(equivalentTokens(calls[0].usage), 835)
  assert.deepEqual(calls.map(call => call.inputDelta), [undefined, 250, undefined, undefined, undefined])
  const stats = summarizeEfficiency([calls])
  assert.equal(stats.measured, 4)
  assert.equal(stats.totals.cacheReadTokens, 2800)
  assert.equal(equivalentTokens(stats.totals), 3540)
  assert.equal(await append(line('event_msg', { type: 'thread_rolled_back', num_turns: 1 })), null)
})

test('空轮询要求同一进程仍运行且仅做轮询，截断按响应去重，回执可以迟到', async t => {
  const append = await openRollout(t)
  const poll = "text(await tools.write_stdin({session_id:12,chars:'',yield_time_ms:1000}))"
  const output = value => ['Script completed\nWall time 5.0 seconds\nOutput:\n', JSON.stringify(value)]
    .map(text => ({ type: 'input_text', text }))
  const empty = output({ session_id: 12, output: '' })
  const first = await append(start + exec('p', poll, 1) + usage('a'))
  assert.equal(first[0].emptyPoll, undefined)
  const calls = await append(result('p', empty, 10)
    + exec('finished', poll, 20) + result('finished', output({ exit_code: 0, output: '' }), 21) + usage('b')
    + exec('mismatch', poll, 30) + result('mismatch', output({ session_id: 13, output: '' }), 31) + usage('c')
    + exec('mixed', poll + ';text(await tools.exec_command({cmd:"pwd"}))', 40) + result('mixed', empty, 42) + usage('d')
    + exec('input', poll.replace("''", "'q'"), 50) + result('input', empty, 51) + usage('e')
    + exec('text', poll, 60) + result('text', output({ session_id: 12, output: 'progress' }), 61) + usage('f')
    + exec('cut', 'script', 70) + result('cut', ['Warning: truncated output (original token count: 2000)',
      '…500 tokens truncated…'].map(text => ({ text })), 71) + usage('g')
    + line('response_item', { type: 'function_call', call_id: 'direct', name: 'write_stdin', arguments: '{"session_id":12}' })
    + usage('h') + line('response_item', { type: 'function_call_output', call_id: 'direct',
      output: 'Process running with session ID 12\nOriginal token count: 0\nOutput:\n' }))
  const report = summarizeEfficiency([calls])
  assert.deepEqual(report.polls.map(row => row.call.index), [0, 7])
  assert.equal(report.pollInput, 1400)
  assert.deepEqual(report.truncated.map(row => row.call.index), [6])
  assert.equal(first[0].emptyPoll, undefined)
  const chunks = ['a', 'b'].map(chunk_id => ({ text: JSON.stringify({ chunk_id, session_id: 12, output: '' }) }))
  const batch = await append(exec('batch', poll + ';' + poll, 80) + usage('i') + result('batch', chunks, 85))
  assert.equal(batch[0].executions, 2)
  assert.equal(batch[0].emptyPoll, undefined)
  const mixed = await append(exec('early', poll, 90) + result('early', empty, 95)
    + line('response_item', { type: 'message', role: 'assistant', id: 'status' }) + usage('j'))
  assert.equal(mixed[0].emptyPoll, undefined)
})

test('按启动时间归属已执行工具，重复读取保留范围，工作目录不同或失败时不合并', async t => {
  const append = await openRollout(t)
  const command = (id, started_at_ms, cmd, cwd = 'file:///work/', exit_code = 0) => line('event_msg', {
    type: 'item_completed', turn_id: 't', started_at_ms,
    item: { type: 'CommandExecution', id, command: ['zsh', '-lc', cmd], exit_code, cwd },
  })
  const first = await append(start + exec('outer', 'script', 10) + usage('a') + result('outer', 'done', 20)
    + exec('other', 'script', 30) + usage('b') + result('other', 'done', 40)
    + command('read', 31, "sed -n '6,14p' './a b.txt'"))
  assert.equal(first[1].executions, 1)
  assert.equal(first[1].repeatedReads, undefined)
  const update = await append(command('late', 12, 'head -n 10 "a b.txt"')
    + command('copy', 13, 'cat "a b.txt"', '/other') + command('failed', 14, 'cat "a b.txt"', '/work', 1))
  assert.deepEqual(update.map(call => call.executions), [3, 1])
  assert.deepEqual(update[1].repeatedReads, [{ path: '/work/a b.txt', range: '6-14', previous: 0, previousRange: '1-10' }])
  assert.equal(await append(command('late', 12, 'head -n 10 "a b.txt"')), undefined)
})

test('仅连续至少三次已确认的单工具且每次推理不超过 128 才列作线索，不跨用户轮次', () => {
  const call = (reasoningTokens, executions = 1) => ({ tools: [{}], executions, reasoningTokens })
  const a = [call(128), call(0), call(1), call(10), call(129), call(7), call(1), call(0, 2), call(1), call(2)]
  const b = [call(1), call(0), call(undefined), call(0), call(0, null), call(0)]
  const report = summarizeEfficiency([a, b])
  assert.equal(report.runs, 1)
  assert.deepEqual(report.single.map(row => row.call), a.slice(0, 4))
  assert.equal(report.measured, 0)
})
