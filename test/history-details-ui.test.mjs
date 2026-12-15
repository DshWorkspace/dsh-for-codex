import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { createElement, memo } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const source = new URL('../src/client/native-dsh/history-details.jsx', import.meta.url)

const load = async () => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
        return { shortCircuit: true, url: 'data:text/javascript,export const Button = "button"' }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url !== source.href) return next(url, context)
      const { code } = transformSync(readFileSync(source, 'utf8'), { loader: 'jsx', jsx: 'automatic' })
      return { format: 'module', shortCircuit: true, source: code }
    },
  })
  try { return await import(source) } finally { hook.deregister() }
}

function elementWith(node, match) {
  if (Array.isArray(node)) return node.map(child => elementWith(child, match)).find(Boolean)
  if (typeof node?.type === 'function') return elementWith(node.type(node.props), match)
  if (node && match(node)) return node
  return node?.props && elementWith(node.props.children, match)
}

async function fixture(nativeFlow = () => null) {
  const { installHistoryDetails } = await load()
  const registrations = new Map()
  const dictionaries = new Map()
  const flow = { inject: () => ({}), component: nativeFlow }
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
      entries: name => name === 'conversation.chat.flow' ? [flow] : [],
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
    tail: () => tail.component({ ...props, turn, ...tail.inject('thread'), t: ctx.locale.bind(tail.locale) }),
    flow: (extra = {}) => flow.component({ ...props, ...flow.inject('thread'), ...extra }),
  }
}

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
    return renderToStaticMarkup(flow({ nodeStore, open, flat, ...extra }))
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
