import assert from 'node:assert/strict'
import test from 'node:test'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { antigravityActivity } from '../src/host/acp/antigravity-usage.mjs'
import { acpProjections, createAcpProjections } from '../src/client/native-acp/projections.js'
import { createAcpEventProjector } from '../src/client/native-acp/events.js'
import { acpContextTimeline } from '../src/client/native-chat/context-timeline.js'

const message = text => [{ type: 'text', text }]
const prompt = (time, text) => ({ kind: 'prompt', time, content: message(text) })
const update = (sessionUpdate, fields, time) => ({ kind: 'update', update: { sessionUpdate, ...fields }, time })
const done = (time, usage) => ({ kind: 'done', time, usage })
const usage = (inputTokens, outputTokens, cachedReadTokens) => ({ inputTokens, outputTokens, cachedReadTokens,
  totalTokens: inputTokens + outputTokens })

test('agy 交错分片按消息 ID 归并，完整正文仍关联聊天中的首次输出位置', () => {
  const log = [
    update('user_message_chunk', { messageId: 'input', content: message('开始')[0] }, 1),
    update('agent_message_chunk', { messageId: 'a', content: message('第一')[0] }, 2),
    update('agent_message_chunk', { messageId: 'b', content: message('预览')[0] }, 3),
    update('agent_message_chunk', { messageId: 'a', content: message('条')[0] }, 4),
    update('agent_message', { messageId: 'b', content: message('第二条') }, 5),
  ]
  const measurements = new Map(['第一条', '第二条'].map((answer, step) => [step, { step, input: 'input', answer }]))
  const { calls } = antigravityActivity({ log, measurements }, log)
  const capabilities = { antigravity: true }
  const events = createAcpEventProjector('agy', '/work', capabilities)(log, 0, 'idle', new Map(), acpHistoryTurns(log))
  const positions = events.filter(row => row.event.type === 'assistant/message').map(row => row.event.data.acpPosition)
  assert.deepEqual(positions, [1, 2])
  assert.deepEqual(calls[1].map(call => call.messagePosition), positions)
})

test('agy 的中间答复和压缩不能用部分明细覆盖已结算的整轮用量', () => {
  const capabilities = { antigravity: true }
  const log = [prompt(10, 'ask'), update('agent_message_chunk', { content: message('reading')[0] }, 11),
    update('tool_call', { toolCallId: 'read', status: 'completed' }, 12),
    update('compaction_update', { status: 'completed' }, 13),
    update('agent_message_chunk', { content: message('answer')[0] }, 14), done(15, usage(300, 20))]
  const turns = acpHistoryTurns(log)
  const entries = createAcpEventProjector('agy', '/work', capabilities)(log, 0, 'idle', new Map(), turns)
  const project = createAcpProjections()
  const read = (calls, from = log.length) => project({ log, status: 'idle', capabilities,
    agyCalls: { 1: calls } }, undefined, from, turns, entries)
  const first = { messagePosition: 1, tools: ['read'], usage: usage(100, 5, 10) }
  const compact = { compaction: true, usage: usage(100, 5, 20) }
  const last = { messagePosition: 4, usage: usage(100, 10, 30) }
  assert.equal(read([], 0).tokenUsage.totalTokens, 320)
  for (const prefix of [[first], [first, compact]]) {
    const partial = read(prefix)
    assert.equal(partial.tokenUsage.totalTokens, 320)
    assert.equal(partial.codexStats.byTurn.get('1').usage.outputTokens, 20)
  }
  const full = read([first, compact, last])
  assert.equal(full.tokenUsage.totalTokens, 320)
  assert.equal(full.tokenUsage.cacheReadTokens, 60)
})

test('ACP 根轮次的 v1 回执、Grok 结算和 v2 空闲记录各计一次，分片和子会话不影响整轮速度', () => {
  const first = usage(100, 20, 30)
  const second = { input_tokens: 200, output_tokens: 25, cached_input_tokens: 120, total_tokens: 225 }
  const third = { inputTokens: '100', outputTokens: '40', cachedReadTokens: '50', totalTokens: '140' }
  const log = [
    prompt(1000, 'first'), update('usage_update', { used: 120, size: 1000 }),
    { kind: 'steer', content: message('extra') },
    update('state_update', { state: 'idle', usage: usage(4000, 200, 0), childSessionId: 'child' }),
    update('usage_update', { used: 700, size: 1000, childSessionId: 'child' }), done(2000, first),
    prompt(3000, 'second'), update('turn_completed', { usage: second }), update('turn_completed', { usage: second }),
    update('state_update', { state: 'idle' }), done(5000),
    prompt(6000, 'third'), update('state_update', { state: 'idle', usage: third }), done(8000),
  ]
  const project = createAcpProjections()
  const partial = project({ log: log.slice(0, 6) }, undefined, 0)
  assert.equal(partial.tokenUsage.totalTokens, 120)
  const result = project({ log }, undefined, 6)
  assert.deepEqual(result, acpProjections({ log }))
  assert.deepEqual(result.contextPressure, { pressureTokens: 120, contextWindow: 1000 })
  assert.deepEqual(result.tokenUsage, {
    uncachedInputTokens: 200, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 85, totalTokens: 485,
  })
  const stats = result.codexStats
  assert.equal(stats.byTurn.size, 3)
  assert.equal(stats.calls, 0)
  assert.equal(stats.timedMs, 5000)
  assert.equal(stats.timedTokens, 85)
  assert.equal(stats.byTurn.get('2').usage.cacheReadTokens, 120)
  assert.equal(stats.partial, false)
  const append = project({ log: [...log, update('agent_message_chunk', { content: message('chunk')[0] })] }, undefined, log.length)
  assert.equal(append.codexStats, stats)
})

test('Claude 的每轮输入与缓存分别累计，推理已含在输出。旧历史缺失用量和计时只标明范围', () => {
  const value = { inputTokens: 15, cachedReadTokens: 40, cachedWriteTokens: 5, outputTokens: 9, thoughtTokens: 4, totalTokens: 69 }
  const log = [prompt(1, 'old'), done(2), prompt(3, 'a'), done(4, value), prompt(5, 'b'), done(6, value)]
    .map(item => ({ ...item, replay: true }))
  const { codexStats, tokenUsage } = acpProjections({ log, capabilities: { claude: true } })
  assert.deepEqual(tokenUsage, { uncachedInputTokens: 30, cacheReadTokens: 80, cacheWriteTokens: 10,
    outputTokens: 18, reasoningTokens: 8, totalTokens: 138 })
  assert.equal(codexStats.byTurn.get('2').usage.totalTokens, 69)
  assert.equal(codexStats.timedTurns, 0)
  assert.equal(codexStats.partial, true)
  assert.equal(codexStats.byTurn.get('1').usage, undefined)
})

test('累计快照以最后一份为准，继承量和重置不归入本轮，未报告缓存时不冒充未命中', () => {
  const status = input => update('session_status', { usage: usage(input, 50),
    context_window: { context_tokens: input, context_window_size: 8192 } })
  const log = [prompt(1, 'a'), status(1100), done(2), prompt(3, 'b'), status(1300), status(1300), done(4)]
  const { tokenUsage, codexStats, contextPressure } = acpProjections({ log })
  assert.equal(tokenUsage.totalTokens, 1350)
  assert.equal(tokenUsage.cacheReadTokens, undefined)
  assert.equal(codexStats.byTurn.get('1').usage, undefined)
  assert.equal(codexStats.byTurn.get('2').usage.totalTokens, 200)
  assert.deepEqual(contextPressure, { pressureTokens: 1300, contextWindow: 8192 })
  const reset = acpProjections({ log: [...log, prompt(5, 'reset'), status(40), done(6)] })
  assert.equal(reset.tokenUsage.totalTokens, 90)
  assert.equal(reset.codexStats.byTurn.get('3').usage, undefined)
})

test('只报告窗口时不造用量和模型请求，压缩清理旧正文，模型切换和零占用分开处理', () => {
  const log = [prompt(1, 'hello'), update('usage_update', { used: 0, size: 100 }),
    update('agent_message_chunk', { content: message('old')[0] }, 3)]
  const project = createAcpProjections()
  const result = project({ log }, undefined, 0)
  assert.equal(result.contextPressure.pressureTokens, 0)
  assert.equal(result.tokenUsage, undefined)
  log.push(update('compaction_update', { status: 'completed' }, 4),
    update('agent_message_chunk', { content: message('new')[0] }, 5), done(6))
  const after = project({ log }, undefined, 3)
  assert.equal(after.contextPressure, undefined)
  const events = createAcpEventProjector('agent')(log, 0, 'idle', new Map(), acpHistoryTurns(log))
  const timeline = acpContextTimeline(events, after.acpCalls)
  assert.equal(timeline.requests.length, 0)
  assert.equal(timeline.events.length, 1)
  assert.deepEqual(timeline.nodes.map(node => node.text), ['new'])
  assert.deepEqual(timeline.archive.map(node => node.text), ['hello', 'old'])
  assert.equal(timeline.current.user, 0)
  assert.ok(timeline.current.assistant > 0)
  assert.equal(timeline.detailRev, undefined)
  const options = currentValue => [{ category: 'model', currentValue }]
  log.push(update('usage_update', { used: 40, size: 100 }))
  assert.equal(project({ log, configOptions: options('one') }, undefined, 6).contextPressure.pressureTokens, 40)
  assert.equal(project({ log, configOptions: options('two') }, undefined, 7).contextPressure, undefined)
})
