import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import protobuf from 'protobufjs'
import { chunk, input, sessionId, step, terminal } from './support/acp-history.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { projectAcpEvents } from '../src/client/native-acp/events.js'
import { searchAcpMessages } from '../src/client/native-acp/history.js'
import { formatAcpMarkdown } from '../src/host/session-markdown.mjs'

const uri = 'file:///home/brain/' + sessionId + '/%E8%AE%BE%E8%AE%A1.png'
const plan = 'file:///home/brain/' + sessionId + '/plan.md'
const writer = () => protobuf.Writer.create()
const approval = writer().uint32(10).string(plan).uint32(42).bytes([]).uint32(56).uint32(1).finish()

// 独立编码 agy 1.6.1 的原生选区。旧版或清理过的记录可能只剩图框坐标。
function comment(path, text, selection) {
  const item = writer().uint32(10).string(path).uint32(34).string(text)
  if (selection === undefined) return item.uint32(42).bytes([]).finish()
  const target = item.uint32(50).fork().uint32(10).fork()
  if (typeof selection === 'string') target.uint32(10).fork().uint32(10).string(selection).ldelim()
  else {
    const image = target.uint32(18).fork().uint32(21).float(0.5)
    if (selection) image.uint32(50).fork().uint32(10).string('image/png').uint32(18).bytes(selection).ldelim()
    image.ldelim()
  }
  return target.ldelim().ldelim().finish()
}

async function artifactHistory(t, respond) {
  const f = await terminal(t, respond)
  const folder = join(f.transport.antigravityHome, 'conversations')
  await mkdir(folder)
  const db = new DatabaseSync(join(folder, sessionId + '.db'))
  t.after(() => db.close())
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB);'
    + 'CREATE TABLE parent_references(idx INTEGER PRIMARY KEY, data BLOB)')
  const save = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,14,3,0,?,?)')
  function artifact(index, items, request = '', header = 'The user has approved this document.') {
    const payload = writer().uint32(154).fork()
    for (const item of items) payload.uint32(58).bytes(item)
    const metadata = writer().uint32(10).fork().uint32(8).int64(1700000000 + index).ldelim().finish()
    save.run(index, metadata, payload.ldelim().finish())
    const target = items[0] === approval ? plan : uri
    return step(index, 'USER_INPUT', 'Comments on artifact URI: ' + target + '\n\n' + header
      + '\n<USER_REQUEST>\n' + request + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>')
  }
  return { ...f, artifact, db }
}

test('agy 评论按文件和原选区归组，保留补充正文、文字引用和缺图位置，复制与检索不带信封', async t => {
  const f = await artifactHistory(t)
  const example = 'Comments on artifact URI: ' + plan + '\n\nThe user has approved this document.'
  const data = input(0, example) + step(1, 'PLANNER_RESPONSE', 'ok')
  await writeFile(f.file, data)
  await f.history.read(f.record)
  const first = f.record.snapshot.log[0]
  assert.equal(first.update.content.text, example)
  assert.equal(first.agyArtifacts, undefined)
  const items = [comment(uri, '左边', null), comment(plan, '原文\n换行', '标题'), comment(uri, '右边', [1, 2, 3]),
    comment(plan, '整份文档'), approval]
  const extra = f.artifact(2, items, '一起修改', 'Selection:\n>Image: 0\n\nComment: "左边"')
  await appendFile(f.file, extra)
  await f.history.read(f.record)
  const { log } = f.record.snapshot
  assert.equal(log[0], first)
  assert.equal(acpHistoryTurns(log).length, 2)
  const last = log.at(-1)
  assert.deepEqual(last.agyArtifacts, { request: '一起修改', groups: [
    { name: '设计.png', comments: [{ text: '左边', selections: [{ image: null }] }, { text: '右边', selections: [{ image: 1 }] }] },
    { name: 'plan.md', approved: true, comments: [
      { text: '原文\n换行', selections: [{ text: '标题' }] }, { text: '整份文档', selections: [] },
    ] },
  ] })
  assert.deepEqual(last.update.content[1], { type: 'image', mimeType: 'image/png', data: 'AQID' })
  const attachment = { attachmentId: 'codex:acp:2:1' }
  const entries = projectAcpEvents(log, 'idle', 'custom', new Map([[attachment.attachmentId, { attachment }]]))
  const row = entries.findLast(({ event }) => event.type === 'user/message').event.data
  assert.equal(row.content[1].attachment, attachment)
  assert.deepEqual(row.source.agyArtifacts, last.agyArtifacts)
  assert.deepEqual(searchAcpMessages(entries, '右边').data.map(hit => hit.itemId), [row.id])
  const text = formatAcpMarkdown(f.record.snapshot, 'custom', events =>
    events.findLast(event => event.type === 'user/message').data.content[0].text)
  assert.equal(text, '设计.png\n左边\n右边\n已批准 · plan.md\n> 标题\n原文\n换行\n整份文档\n\n一起修改')
  await writeFile(f.full, data + extra)
  await f.history.read(f.record)
  assert.deepEqual(f.record.snapshot.log.at(-1), last)
})

test('agy 连接后恢复批准和连续图片评论，保留分支链接、重复输入、同轮附言和计量', async t => {
  const f = await artifactHistory(t, method => {
    const emit = update => f.record.update(update)
    assert.equal(method, 'session/load')
    emit(chunk('user', '重复'))
    emit(chunk('agent', '计划 ' + plan.replace(sessionId, 'parent')))
    emit(chunk('agent', '已执行'))
    emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '检查' } })
    emit(chunk('agent', '第一版'))
    emit(chunk('agent', '第二版'))
    emit(chunk('user', '重复'))
    emit(chunk('agent', '最后'))
    return {}
  })
  f.db.prepare('INSERT INTO parent_references VALUES (0,?)')
    .run(writer().uint32(16).uint32(1).uint32(50).string('parent').finish())
  const reply = (index, text, extra) => step(index, 'PLANNER_RESPONSE', text,
    { input_tokens: index, output_tokens: 10, ...extra })
  const feedback = (index, bytes, text) => f.artifact(index, [comment(uri, '修改', bytes)], text, 'Selection:\n>Image: 0\n\nComment: "修改"')
  await writeFile(f.full, input(0, '重复') + reply(1, '计划 ' + plan) + f.artifact(2, [approval]) + reply(3, '已执行')
    + feedback(4, [1]) + reply(5, '第一版', { thinking: '检查' }) + feedback(6, [2]) + reply(7, '第二版')
    + feedback(8, [3], '重复') + reply(9, '最后'))
  await f.history.read(f.record)
  const before = f.record.snapshot.log.filter(entry => entry.agyArtifacts)
  assert.equal(before.length, 4)
  await f.history.use(f.record, t.signal, () => {})
  const { log, agyCalls } = f.record.snapshot
  assert.equal(acpHistoryTurns(log).length, 5)
  assert.deepEqual(log.filter(entry => entry.agyArtifacts), before)
  assert.equal(log[1].update.content.text, '计划 ' + plan.replace(sessionId, 'parent'))
  assert.equal(log[5].update.sessionUpdate, 'agent_thought_chunk')
  assert.deepEqual(Object.values(agyCalls).map(calls => calls[0].step), [1, 3, 5, 7, 9])
  assert.deepEqual(f.calls.map(([method]) => method), ['session/load'])
})

test('agy 重放确实遗漏普通输入或对应回复不符时保留只读历史并拒绝投递', async t => {
  for (const change of ['missing', 'mismatch', 'substitution']) {
    const f = await artifactHistory(t, () => {
      const emit = update => f.record.update(update)
      emit(chunk('user', 'first'))
      emit(chunk('agent', 'ok'))
      if (change === 'substitution') emit(chunk('user', 'unrelated'))
      emit(chunk('agent', change === 'mismatch' ? 'another reply' : 'reply'))
      if (change !== 'missing') emit(chunk('user', 'last'))
      return {}
    })
    await writeFile(f.full, input(0, 'first') + step(1, 'PLANNER_RESPONSE', 'ok') + f.artifact(2, [approval])
      + step(3, 'PLANNER_RESPONSE', 'reply') + input(4, 'last'))
    await f.history.read(f.record)
    const original = f.record.snapshot.log
    await assert.rejects(f.history.use(f.record, t.signal, () => assert.fail('不能投递')), { status: 409 })
    assert.equal(f.record.snapshot.log, original)
  }
})

test('agy 无法核对的原生记录保留日志文字，移除环境附录，不读 URI 指向的文件', async t => {
  const f = await artifactHistory(t)
  const data = f.artifact(0, [approval], '说明')
  f.db.exec("UPDATE steps SET metadata = X'0a020801'")
  await writeFile(f.full, data)
  await f.history.read(f.record)
  const [entry] = f.record.snapshot.log
  assert.equal(entry.agyArtifacts, undefined)
  assert.match(entry.update.content.text, /approved this document\.\n\n说明$/)
  assert.doesNotMatch(entry.update.content.text, /USER_REQUEST|private/)
})
