import test from 'node:test'
import assert from 'node:assert/strict'
import { sourceModels } from '../src/client/native-dsh/aggregate-search.js'

test('聚合候选保留来源和供应商，同名模型只在执行时创建指定草稿', async () => {
  const calls = []
  const open = async id => { calls.push(id); return 'target' }
  const model = { id: 'same', name: 'Same' }
  const models = sourceModels('Codex', ['a', 'b'].map(id => ({ id, name: id, models: [model] })), open)
  assert.equal(new Set(models.map(row => row.id)).size, 2)
  assert.match(models[0].detail, /Codex/)
  assert.deepEqual(calls, [])
  assert.deepEqual(await models[1].run('selected'), { sessionId: 'target', model: 'same', provider: 'b' })
  assert.deepEqual(calls, ['selected'])
})

test('ACP 模型在执行后使用真实会话的提供商，不能用 Agent 配置 ID 替代', async () => {
  const { acpModelGroup } = await import('../src/client/native-acp/model-options.js')
  const group = acpModelGroup([{ category: 'model', name: 'Options', type: 'select', id: 'model', options: [
    { name: 'Group', options: [{ name: 'Example', value: 'native' }] },
  ] }])
  const [choice] = sourceModels('Agent', [group], async () => 'agent:draft')
  assert.equal((await choice.run('folder')).provider, 'agent:draft')
})
