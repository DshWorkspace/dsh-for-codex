import assert from 'node:assert/strict'
import test from 'node:test'
import { adaptSlot } from '../src/client/native-dsh/slot-adapter.js'

test('纯组件适配不写入原生注入函数，替换后恢复旧条目，释放时保留其他插件的改动', () => {
  const original = () => 'native'
  const first = { component: original }
  const second = { component: original, get inject() { return original } }
  let current = first
  let notify
  const ctx = {
    effect: start => start(),
    slots: { entries: () => [current] },
    on(event, handler) {
      assert.equal(event, 'slots/changed')
      notify = handler
      return () => { notify = undefined }
    },
  }
  const stop = adaptSlot(ctx, 'example', () => true, (inject, Native) => ({
    inject, component: () => Native() + ' adapted',
  }), { optionalInject: true })
  assert.equal(first.component(), 'native adapted')
  assert.equal(Object.hasOwn(first, 'inject'), false)
  current = second
  notify('example')
  assert.equal(first.component, original)
  assert.equal(second.component(), 'native adapted')
  second.component = () => 'other'
  stop()
  assert.equal(second.component(), 'other')
  assert.equal(notify, undefined)
})
