import assert from 'node:assert/strict'
import test from 'node:test'
import { OpenCode } from '@opencode/client'
import { openCodeOptions } from '../src/host/acp/opencode/options.mjs'
import { acpModelGroup } from '../src/client/native-acp/model-options.js'

const location = { directory: '/work/项目 A&B' }
const info = { id: 'ses_one', agent: 'plan', model: { providerID: 'first', id: 'team/m', variant: 'high' }, location }
const model = { id: 'team/m', modelID: 'upstream-id', name: 'M', providerID: 'first', enabled: true,
  variants: [{ id: 'low' }, { id: 'high', body: { token: 'private' } }], headers: { authorization: 'private' } }
const build = { id: 'build', name: 'Build', mode: 'primary', system: 'private' }

function fixture(data, write) {
  const owner = new AbortController()
  const reads = []
  const writes = []
  const client = OpenCode.make({ baseUrl: 'http://localhost', async fetch(url, init) {
    assert.equal(init.signal, owner.signal)
    if (init.method === 'GET') {
      assert.equal(url.searchParams.get('location[directory]'), location.directory)
      const path = url.pathname.slice('/api/'.length)
      reads.push(path)
      return Response.json({ location, data: data[path] ?? (path === 'model/default' ? null : []) })
    }
    writes.push([init.method, url.pathname, JSON.parse(init.body)])
    return write?.() ?? new Response(null, { status: 204 })
  } })
  return { reads, writes, owner, open: session => openCodeOptions(client, session, owner.signal) }
}

test('OpenCode 按工作目录列出可用模型、Agent、命令与技能，隐藏原始配置和技能正文', async () => {
  const { reads, writes, open } = fixture({
    model: [model, { ...model, id: 'disabled', enabled: false }, { ...model, type: 'speech', id: 'voice' }],
    agent: [build, { id: 'plan', name: 'Plan', mode: 'all', request: { headers: { key: 'private' } } },
      { ...build, id: 'internal', hidden: true }, { ...build, id: 'child', mode: 'subagent' }],
    command: [{ name: 'check', description: 'Run checks', prompt: 'private' }],
    skill: [{ name: 'check', id: 'hidden' }, { name: 'review', id: 'skl_review', content: 'private', path: 'private' }],
  })
  const options = await open(info)
  assert.deepEqual(reads.sort(), ['agent', 'command', 'model', 'skill'])
  assert.deepEqual(writes, [])
  assert.doesNotMatch(JSON.stringify(options), /private|upstream-id|skl_review/)
  assert.deepEqual(options.availableCommands.map(item => [item.name, !!item.skill]), [
    ['compact', false], ['check', false], ['review', true],
  ])
  assert.deepEqual([...options.skills], [['review', 'skl_review']])
  const group = acpModelGroup(options.configOptions)
  assert.equal(group.current, 'first/team/m')
  assert.deepEqual(group.models.map(item => item.id), [group.current])
  assert.equal(group.effortId, 'variant')
  assert.equal(group.reasoningEffort, 'high')
  const mode = options.configOptions.find(item => item.category === 'mode')
  assert.equal(mode.currentValue, 'plan')
  assert.deepEqual(mode.options.map(item => item.value), ['build', 'plan'])
  for (const [key, value] of [['mode', 'internal'], ['mode', 'child'], ['model', 'first/disabled'],
    ['model', 'first/upstream-id'], ['permission', 'allow'], ['variant', 'unknown']]) {
    await assert.rejects(options.configure(key, value), { status: 409 })
  }
  assert.deepEqual(writes, [])
})

test('OpenCode 切换仅作用于目标会话，沿用别名、更换模型清除原档位，不能提交失效变体', async () => {
  const second = { ...model, providerID: 'second', variants: [{ id: 'fast' }, { id: 'slow' }],
    experimental: { defaultVariant: 'fast' } }
  const { open, owner, writes } = fixture({ model: [model, second], agent: [build] })
  const { configure } = await open(info)
  const variant = await configure('variant', 'low')
  assert.equal(acpModelGroup(variant.configOptions).reasoningEffort, 'low')
  const changed = acpModelGroup((await configure('model', 'second/team/m')).configOptions)
  assert.equal(changed.current, 'second/team/m')
  assert.equal(changed.reasoningEffort, 'fast')
  await assert.rejects(configure('variant', 'low'), { status: 409 })
  await configure('variant', 'slow')
  const { configOptions } = await configure('mode', 'build')
  assert.equal(configOptions.find(option => option.id === 'mode').currentValue, 'build')
  assert.equal(acpModelGroup(configOptions).reasoningEffort, 'slow')
  owner.abort()
  await assert.rejects(configure('mode', 'build'), { name: 'AbortError' })
  assert.deepEqual(writes, [
    ['POST', '/api/session/ses_one/model', { model: { providerID: 'first', id: 'team/m', variant: 'low' } }],
    ['POST', '/api/session/ses_one/model', { model: { providerID: 'second', id: 'team/m' } }],
    ['POST', '/api/session/ses_one/model', { model: { providerID: 'second', id: 'team/m', variant: 'slow' } }],
    ['POST', '/api/session/ses_one/agent', { agent: 'build' }],
  ])
  assert.equal(info.model.variant, 'high')
})

test('OpenCode 冷启动可返回空目录，重新获取默认模型不会写回会话，手动选择之后可恢复默认档', async () => {
  const data = {}
  const { open, writes } = fixture(data)
  const session = { id: info.id, location }
  assert.deepEqual((await open(session)).configOptions, [])
  data.model = [model]
  data['model/default'] = model
  data.agent = [build]
  const { configOptions, configure } = await open(session)
  assert.equal(acpModelGroup(configOptions).current, 'first/team/m')
  assert.equal(configOptions.find(item => item.id === 'variant').currentValue, 'default')
  assert.equal(configOptions.find(item => item.id === 'mode').currentValue, undefined)
  assert.deepEqual(writes, [])
  await configure('variant', 'low')
  await configure('variant', 'default')
  assert.deepEqual(writes.at(-1)[2].model, { providerID: 'first', id: 'team/m', variant: 'default' })
})

test('OpenCode 拉取选项期间撤销订阅不再发布，选项被原生拒绝时不泄露错误详情或沿用失败选择', async () => {
  const data = { model: [model, { ...model, id: 'another', variants: [] }] }
  const pending = fixture(data)
  const request = pending.open(info)
  pending.owner.abort()
  await assert.rejects(request, { name: 'AbortError' })
  let reject = true
  const { open, writes } = fixture(data, () => reject
    ? Response.json({ _tag: 'InvalidRequestError', message: 'private' }, { status: 400 }) : undefined)
  const { configure } = await open(info)
  await assert.rejects(configure('model', 'first/another'), error => error.status === 409 && !error.message.includes('private'))
  reject = false
  await configure('variant', 'low')
  assert.deepEqual(writes.at(-1)[2].model, { providerID: 'first', id: 'team/m', variant: 'low' })
})
