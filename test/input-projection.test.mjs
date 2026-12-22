import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectionReader } from '../src/host/codex-input-index.mjs'
import { encodeQuestionReplies } from '../src/shared/question-replies.js'

test('本机 Codex 投影核实来源和路径，回退后按新 ID 提取，游标相同的版本变化仍然失效', async t => {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime/inputs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = 'original'
  const replacement = '01234567-89ab-cdef-0123-456789abcdef'
  const path = join(directory, 'rollout-date_' + replacement + '.jsonl')
  const thread = { id, source: 'cli', historyMode: 'paginated', path }
  await writeFile(path + '.zst', '')
  using state = new DatabaseSync(join(directory, 'state_5.sqlite'))
  state.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, source TEXT, history_mode TEXT, archived INTEGER)')
  state.prepare('INSERT INTO threads VALUES (?,?,?,?,0)').run(id, path, thread.source, thread.historyMode)
  using db = new DatabaseSync(join(directory, 'thread_history_1.sqlite'))
  db.exec(`CREATE TABLE thread_history_projection_state(thread_id TEXT, next_rollout_ordinal INTEGER, items_revision TEXT);
    CREATE TABLE thread_items(thread_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT)`)
  db.prepare('INSERT INTO thread_history_projection_state VALUES (?,4,?)').run(replacement, 'one')
  const save = db.prepare('INSERT INTO thread_items VALUES (?,?,?,?)')
  const user = text => JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text }] })
  save.run(replacement, 1, 'userMessage', user('查询显存'))
  save.run(replacement, 2, 'agentMessage', JSON.stringify({ type: 'agentMessage', phase: 'commentary', text: '检查中' }))
  save.run(replacement, 4, 'agentMessage', JSON.stringify({ type: 'agentMessage', phase: 'final_answer', text: '答复正文' }))
  save.run(replacement, 5, 'reasoning', '不应读取推理')
  save.run(replacement, 3, 'userMessage', user(encodeQuestionReplies([{ questionItemId: 'id', question: '题目', answer: '答复' }])))
  const read = projectionReader(directory, t.signal)
  const [initial, other, archived, foreign] = await read([thread, { ...thread, path: 'foreign' },
    { ...thread, archived: true }, { ...thread, source: 'exec' }], true)
  assert.deepEqual(initial.texts, ['答复', '查询显存'])
  const withReplies = projectionReader(directory, t.signal, true)
  const [messages] = await withReplies([thread], true)
  assert.deepEqual(messages.texts, [{ reply: 'final', text: '答复正文' }, '答复',
    { reply: 'commentary', text: '检查中' }, '查询显存'])
  assert.deepEqual([other, archived, foreign], [null, null, null])
  assert.deepEqual(await read([thread]), [{ version: initial.version }])
  db.exec("UPDATE thread_history_projection_state SET items_revision='two'; DELETE FROM thread_items WHERE rollout_ordinal=1")
  const [next] = await read([thread], true)
  assert.notEqual(next.version, initial.version)
  assert.deepEqual(next.texts, ['答复'])
  state.exec('DELETE FROM threads')
  assert.deepEqual(await read([thread], true), [null])
})
