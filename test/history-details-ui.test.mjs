import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { createElement, memo } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectCodexTurns } from '../src/client/native-chat/events.js'
import { delegatedPrompt } from '../src/shared/codex-delegation.js'

const source = new URL('../src/client/native-dsh/history-details.jsx', import.meta.url)

const load = async () => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
        return { shortCircuit: true, url: 'data:text/javascript,export const Button = "button"' }
      }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client') {
        return { shortCircuit: true, url: 'data:text/javascript,export const IconChevronDownOutlineRegular = "i", JsonBlock = "pre"' }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
      const loader = /\.(jsx|tsx|ts)$/.exec(url)?.[1]
      if (!loader) return next(url, context)
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader, jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try {
    const { installHistoryDetails } = await import(source)
    const { TurnProcessNodeView } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnProcessNodeView.tsx')
    const { zh } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/locale.ts')
    const { messageDefinition } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/message.ts')
    const { nextTurnInboxDefinition } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/inbox.ts')
    const { contextBody } = await import('@deepseek-ai/dsh-client-ui-chat/src/client/chat/ContextBody.tsx')
    const { detailsCardModel } = await import('@deepseek-ai/dsh-client-ui-tool/src/client/tool/models/details-card-model.ts')
    return { installHistoryDetails, TurnProcessNodeView, zh, messageDefinition, nextTurnInboxDefinition,
      contextBody, detailsCardModel }
  } finally { hook.deregister() }
}

test('跨会话委派保留轮首与轮中位置，来源与气泡正文分开传递', async () => {
  const { messageDefinition, nextTurnInboxDefinition: inbox } = await load()
  const prompt = '检查 <a> & &lt;\n' + '原文'.repeat(1200) + '结尾'
  const first = { type: 'functionCallOutput', id: 'first', name: 'create_thread', namespace: 'codex_tui',
    output: delegatedPrompt('source', prompt) }
  const followup = { ...first, id: 'more', name: 'send_message_to_thread', namespace: 'codex_app',
    output: [{ type: 'input_text', text: delegatedPrompt('other', '补充消息') }] }
  const entries = projectCodexTurns([{ id: 'work', status: 'completed', items: [
    first, { type: 'commandExecution', id: 'run', command: 'pwd', status: 'completed', exitCode: 0 }, followup,
  ] }])
  let claim
  const reader = { previous: kind => kind === inbox.kind ? claim : undefined }
  const nodes = []
  for (const { event } of entries) {
    const start = { event, location: { kind: 'step', turn: { turn: 1 }, step: { step: 1 } } }
    if (inbox.match(event)) claim = { state: inbox.start({}, start, reader) }
    if (messageDefinition.match(event)) {
      const state = messageDefinition.start({}, start, reader)
      nodes.push(messageDefinition.buildViewNode({ state, start }))
    }
  }
  const calls = entries.filter(({ event }) => event.type === 'tool/call')
  assert.deepEqual(calls.map(({ event }) => event.data.callId), ['run'])
  assert.deepEqual(nodes.map(node => node.kind), ['turn-trigger', 'context'])
  const [trigger, relay] = nodes
  assert.equal(trigger.groupTree, 'input')
  assert.ok(trigger.anchorSeq < calls[0].event.seq && calls[0].event.seq < relay.anchorSeq)
  assert.deepEqual(nodes.map(({ data }) => [data.source.codexDelegation, data.source.senderSessionId, data.content[0].text]),
    [[true, 'source', prompt], [true, 'other', '补充消息']])
})

test('DSH 原生 relay 展示发送方和答复，发送回执展示目标和后续任务', async () => {
  const { messageDefinition, contextBody, detailsCardModel, zh } = await load()
  const received = { a: { id: 'a', author: '/root/review', kind: 'FINAL_ANSWER', text: '检查结束', completedAtMs: 200 } }
  const sent = { b: { tool: 'followupTask', encrypted: true } }
  const items = [{ id: 'b', type: 'subAgentActivity', kind: 'interacted', agentPath: '/root/review', agentThreadId: 'child', completedAtMs: 300 }]
  const entries = projectCodexTurns([{ id: 'turn', status: 'completed', items }], { turnAgentMessages: { turn: { received, sent } } })
  const event = entries.find(entry => messageDefinition.match(entry.event)).event
  const start = { event, location: { kind: 'turn', turn: { turn: 1 } } }
  const state = messageDefinition.start({}, start, { previous: () => undefined })
  const node = messageDefinition.buildViewNode({ state, start })
  assert.equal(node.kind, 'context')
  const t = (key, args) => zh[key].replace('{session}', args?.session)
  const { rendered, body } = contextBody(node.data.form, { ...node.data, t })
  assert.equal(rendered, 'relay')
  assert.match(renderToStaticMarkup(body), /来自会话 \/root\/review.*最终答复.*检查结束/s)
  const call = entries.find(entry => entry.event.type === 'tool/call').event.data
  const result = entries.find(entry => entry.event.type === 'tool/result').event.data.message
  const details = detailsCardModel({ kind: 'tool-result', call: { name: call.name, argsRaw: call.arguments },
    content: result.content, isError: result.isError }, key => key, 'zh')
  assert.equal(details.items[0].title, '/root/review')
  assert.equal(details.items[0].badge.label, 'detail.receipt.delivered')
  assert.match(details.items[0].description, /后续任务.*正文已加密/s)
})

function elementWith(node, match) {
  if (Array.isArray(node)) return node.map(child => elementWith(child, match)).find(Boolean)
  if (typeof node?.type === 'function') return elementWith(node.type(node.props), match)
  if (node && match(node)) return node
  return node?.props && elementWith(node.props.children, match)
}

async function fixture(nativeFlow = () => null) {
  const { installHistoryDetails, TurnProcessNodeView, zh } = await load()
  const registrations = new Map()
  const dictionaries = new Map()
  const flow = { inject: () => ({}), component: nativeFlow }
  const process = { options: { key: 'turn-process' }, component: TurnProcessNodeView }
  const turn = { start: { data: { codexTurnId: 'native-turn' } }, status: 'open' }
  const timeline = { turnOrder: [15], turns: new Map([[15, turn]]) }
  const details = { 'native-turn': { loading: false } }
  const requests = []
  const session = { loadHistoryDetails(turnId) {
    details[turnId] = { loading: true }
    return new Promise((resolve, reject) => requests.push({ turnId, resolve, reject }))
  } }
  const ctx = {
    effect: activate => activate(),
    inject: (_services, activate) => activate(ctx),
    on: () => () => {},
    sessions: { binding: () => ({ session }) },
    locale: { register: (key, copy) => dictionaries.set(key, copy), bind: key => label => dictionaries.get(key).zh[label] },
    slots: {
      inject: (_slot, activate) => activate(),
      entries: name => name === 'conversation.chat.flow' ? [flow] : name === 'conversation.chat.node' ? [process] : [],
      register: (options, component) => registrations.set(options.name, { ...options, component }),
    },
  }
  installHistoryDetails(ctx)
  const props = {
    useProjection: (key, select) => select(key === 'historyDetails' ? details : undefined),
    useChat: select => select({ timeline }),
  }
  const tail = registrations.get('conversation.chat.turnTail')
  return { turn, details, requests,
    title: turn => renderToStaticMarkup(createElement(process.component, {
      node: { location: { kind: 'turn', turn }, data: { turn: 1 } },
      turnProcess: { foldable: true, hasContent: true, open: false }, t: key => zh[key],
    })),
    tail: () => tail.component({ ...props, turn, ...tail.inject('thread'), t: ctx.locale.bind(tail.locale) }),
    flow: (extra = {}) => flow.component({ ...props, ...flow.inject('thread'), ...extra }),
  }
}

test('压缩完成后折叠标题直接说明压缩，普通和未成功的轮次沿用原生标题', async () => {
  const { title } = await fixture()
  const compact = { id: 'compact', type: 'contextCompaction' }
  const reply = { id: 'reply', type: 'agentMessage', text: 'ok' }
  function render(items, status = 'completed') {
    const entries = projectCodexTurns([{ id: 'turn', items, status, startedAt: 10, completedAt: 72 }])
    return title({ status: 'closed', start: entries[0].event, end: entries.at(-1).event })
  }
  assert.match(render([compact]), /aria-expanded="false".*上下文已压缩，整轮用时 /)
  assert.match(render([compact, reply]), /上下文已压缩/)
  assert.match(render([reply]), /已完成，用时 /)
  assert.match(render([compact], 'interrupted'), /已停止/)
  assert.match(render([compact], 'failed'), /失败/)
})

test('单独的压缩使用 DSH 平铺过程，展开轮次就能看到 compact，混合过程保持原生分组', async () => {
  const Group = memo(({ usePresentation }) => usePresentation(policy => policy.stepGrouping))
  const Flow = memo(props => createElement(Group, { ...props, groupKey: 'step' }))
  const { flow, turn } = await fixture(Flow)
  turn.status = 'closed'
  function grouping(...keys) {
    const nodeStore = { get: kind => ({ kind }) }
    const useChatGroup = (_, select) => select({ members: keys.map(key => ({ key })) })
    const usePresentation = select => select({ stepGrouping: 'collapsed' })
    return renderToStaticMarkup(flow({ nodeStore, useChatGroup, usePresentation }))
  }
  assert.equal(grouping('compaction'), 'none')
  assert.equal(grouping('tool-call', 'compaction'), 'collapsed')
  assert.equal(grouping('assistant-step'), 'collapsed')
})

test('历史回复补页后沿用同一行，原生节点仍按最新步号读取', async () => {
  const Seat = memo(() => null)
  const Flow = memo(props => createElement(Seat, { ...props, key: props.nodeKey }))
  const { flow } = await fixture(Flow)
  function seat(step, messageId, groupPart, status = 'closed') {
    const nodeKey = `assistant-step:1:${step}`
    const node = { kind: 'assistant-step', location: { turn: { start: { data: { codexTurnId: 'long' } }, status } },
      data: { finalNode: { messageId } } }
    const nodeStore = { get: key => key === nodeKey ? node : undefined }
    const wrapper = flow({ nodeKey, nodeStore, groupPart }).props.children[0]
    return wrapper.type.type(wrapper.props)
  }
  const before = seat(1, 'answer')
  const after = seat(5, 'answer')
  assert.equal(before.key, after.key)
  assert.notEqual(before.props.nodeKey, after.props.nodeKey)
  assert.notEqual(before.key, seat(1, 'earlier').key)
  assert.notEqual(seat(2, 'split', 'reasoning').key, seat(2, 'split', 'response').key)
  assert.equal(seat(5, 'answer', undefined, 'open').key, after.key)
  assert.equal(seat(5, undefined, undefined, 'open').key, 'assistant-step:1:5')
})

test('已折叠的历史过程延迟挂载工具，展开、平铺和运行中的过程保留全部内容', async () => {
  const members = ['command', 'question', 'reasoning'].map(key => ({ key }))
  const Header = ({ open }) => createElement('button', { 'aria-expanded': open }, '过程')
  const Members = ({ members }) => members.map(member => member.key)
  const Group = memo(({ open, flat }) => createElement('div', { 'data-step-process': '', 'data-group-expanded-mode': flat || undefined },
    createElement('div', {}, createElement(Header, { open })),
    createElement('div', { 'data-step-process-body': '' }, createElement(Members, { members }))))
  const Flow = memo(props => createElement(Group, { ...props, groupKey: 'tools' }))
  const { flow } = await fixture(Flow)
  function render(status, open, flat = false, extra = {}) {
    const nodeStore = { get: key => ({
      kind: key === 'reasoning' ? 'assistant-step' : 'tool-call', location: { kind: 'step', turn: { status } },
      data: { root: { kind: 'tool-result', meta: { codexQuestionReply: key === 'question' } } },
    }) }
    return renderToStaticMarkup(flow({ nodeStore, open, flat, useChatGroup: (_, select) => select({ members }), ...extra }))
  }
  const collapsed = render('closed', false)
  assert.doesNotMatch(collapsed, /command/)
  assert.match(collapsed, /questionreasoning/)
  assert.match(render('closed', true), /commandquestionreasoning/)
  assert.match(render('open', false), /commandquestionreasoning/)
  assert.match(render('closed', false, true), /commandquestionreasoning/)
  assert.match(render('closed', false, false, { historySession: undefined }), /commandquestionreasoning/)
})

const button = node => elementWith(node, element => element.type === 'button')
const status = node => elementWith(node, element => element.props?.role === 'status')?.props.children

test('摘要显示自动补读状态，失败时可用原生轮次 ID 重试', async () => {
  const { tail, turn, details, requests } = await fixture()
  turn.status = 'closed'
  assert.equal(button(tail()), undefined)
  assert.equal(status(tail()), '正在加载本轮详情…')
  details['native-turn'] = { loading: false, error: 'connection failed' }
  assert.equal(status(tail()), '无法加载本轮详情。')
  assert.equal(button(tail()).props.children, '重试加载本轮详情')
  const retry = button(tail()).props.onClick()
  assert.equal(requests[0].turnId, 'native-turn')
  assert.equal(button(tail()), undefined)
  assert.equal(status(tail()), '正在加载本轮详情…')
  delete details['native-turn']
  requests[0].resolve()
  await retry
  assert.equal(status(tail()), undefined)
})

test('进行中的摘要在聊天流提供补读状态，轮次结束后由原生尾部接管', async () => {
  const { flow, tail, turn } = await fixture()
  assert.equal(status(flow()), '正在加载本轮详情…')
  turn.status = 'closed'
  assert.equal(status(flow()), undefined)
  assert.equal(status(tail()), '正在加载本轮详情…')
})
