import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAcpEventProjector } from '../src/client/native-acp/events.js'

function card(name, rawInput, rawOutput, fields = {}) {
  const update = { sessionUpdate: 'tool_call', toolCallId: 'id', name, title: '原始标题',
    rawInput, rawOutput, status: 'completed', ...fields }
  const project = createAcpEventProjector('custom', '/work', { antigravity: true })
  const events = project([{ kind: 'update', time: 1, update }], 0, 'idle', new Map(), []).map(row => row.event)
  const call = events.find(e => e.type === 'tool/call').data
  const { meta, message } = events.find(e => e.type === 'tool/result').data
  return { name: call.name, args: JSON.parse(call.arguments), meta, output: message.content[0].text, error: message.isError }
}

test('命令只解析回执头，优先结构化退出码，失败、取消和缺失回执保留原文', () => {
  const run = (raw, status) => card('run_command', { CommandLine: 'cmd' }, raw, status && { status })
  const text = 'Command exited with code 0.\n\nCommand output:\nignored\nCommand exited with code 4.'
  assert.equal(run(text).output, 'ignored\nCommand exited with code 4.')
  assert.equal(run({ output: text, exit_code: 2 }).output, 'ignored\nCommand exited with code 4.\n[exit code: 2]')
  assert.equal(run(text + '\n[exit code: 2]').output, 'ignored\nCommand exited with code 4.\n[exit code: 2]\n[exit code: 0]')
  const unknown = run('output\nCommand exited with code 2.')
  assert.equal(unknown.args.description, undefined)
  assert.equal(unknown.output, 'output\nCommand exited with code 2.')
  const content = [{ type: 'content', content: { type: 'text', text: 'from ACP' } }]
  assert.equal(card('run_command', { CommandLine: 'cmd' }, { exit_code: 0 }, { content }).output, 'from ACP')
  for (const status of ['failed', 'cancelled']) {
    const failure = run(text, status)
    assert.equal(failure.error, true)
    assert.equal(failure.output, text)
  }
})

test('读图和生成图片仅凭成功回执定位文件，其他二进制与残缺行保留原文', () => {
  const read = (text, status) => card('read_file', { Path: 'image.png' }, text, status && { status })
  const image = read('Showing binary file of type image/png')
  assert.equal(image.name, 'read_image')
  assert.deepEqual(image.meta, { path: '/work/image.png', acpImage: true })
  assert.equal(read(image.output, 'failed').meta, undefined)
  for (const value of ['Showing binary file of type audio/wav', 'Showing lines 2-4 of 4\n2: only']) {
    const file = read(value)
    assert.equal(file.name, 'read')
    assert.equal(file.output, value)
    assert.equal(file.meta, undefined)
  }
  const saved = 'Generated image is saved at my image.jpg.'
  const generated = card('generate_image', { Prompt: 'draw' }, 'Duration: 2s\n' + saved)
  assert.equal(generated.name, 'imageGeneration')
  assert.equal(generated.meta.path, '/work/my image.jpg')
  assert.equal(card('generate_image', {}, 'other\n' + saved).meta, undefined)
  assert.equal(card('generate_image', {}, saved, { status: 'failed' }).meta, undefined)
})

test('agy 失败或取消时首行给出实际原因，只移除回执开头的计时和执行器前缀', () => {
  const header = 'Created At: 2026-12-19T04:17:26+08:00\r\nCompleted At: 2026-12-19T04:17:30+08:00\r\n'
  const body = 'file does not exist\nCreated At: data'
  const failed = card('read_file', { Path: 'a' }, header + 'Encountered error in step execution: ' + body, { status: 'failed' })
  assert.equal(failed.error, true)
  assert.equal(failed.output, body)
  assert.equal(card('run_command', { CommandLine: 'pwd' }, header + 'Duration: 4s\nStep was canceled',
    { status: 'cancelled' }).output, 'Step was canceled')
  assert.equal(card('unknown', {}, 'Created At: data\n' + body, { status: 'failed' }).output, 'Created At: data\n' + body)
})

test('agy 的 MCP 以原始调用身份交给通用工具行，第三方同名命令不能派发为本地工具', () => {
  const input = { ServerName: 'external', ToolName: 'bash', Arguments: { command: 'pwd' } }
  const result = card('call_mcp_tool', input, 'ok', { title: 'bash' })
  assert.equal(result.name, 'call_mcp_tool')
  assert.deepEqual(result.args, input)
  assert.equal(result.output, 'ok')
  assert.equal(result.meta, undefined)
})

test('编辑优先原生差异，终端回执只还原明确的替换和新建，不伪造覆盖前的内容', () => {
  const input = { Path: 'a', Target: 'old', Replacement: 'new' }
  const receipt = 'Made 1 replacement in a starting at line 2 (+1/-1 lines).'
  const path = '/work/a'
  const edit = card('edit_file', input, receipt)
  assert.deepEqual(edit.meta.diffs, [{ path, oldText: 'old', newText: 'new' }])
  assert.equal(card('edit_file', input, receipt, { status: 'failed' }).meta, undefined)
  assert.equal(card('edit_file', { ...input, Path: 'b' }, receipt).meta, undefined)
  const write = { Path: 'a', Content: 'next', Overwrite: true }
  const content = [{ type: 'diff', path: 'a', oldText: 'first\nold', newText: 'first\nnew' }]
  assert.equal(card('edit_file', input, 'denied', { status: 'failed', content }).meta, undefined)
  for (const [name, args] of [['edit_file', input], ['write_file', write]]) {
    const result = card(name, args, receipt, { content })
    assert.deepEqual(result.meta.diffs, [{ path, oldText: 'first\nold', newText: 'first\nnew' }])
    assert.equal(result.meta.codexFileChanges.length, 1)
  }
  const overwritten = card('write_file', write, 'Created file.')
  assert.equal(overwritten.name, 'write')
  assert.equal(overwritten.args.content, undefined)
  assert.equal(overwritten.meta, undefined)
  assert.deepEqual(card('write_file', { ...write, Overwrite: false }, 'Created file.').meta.diffs,
    [{ path, oldText: null, newText: 'next' }])
})

test('搜索、任务和子代理保留操作目标，不按标题或未知动作猜测工具', () => {
  const query = card('search_web', { query: 'words' }, 'result')
  assert.equal(query.name, 'web_search')
  assert.equal(query.args.query, 'words')
  assert.equal(query.output, 'result')
  const task = Action => card('manage_task', { Action, TaskId: 'job' })
  assert.equal(task('list').name, 'job_list')
  assert.equal(card('manage_task', { Action: 'list' }, 'No background tasks are currently running.').output, '(no background jobs)')
  assert.equal(task('status').name, 'job_output')
  assert.equal(task('kill').name, 'job_kill')
  assert.equal(task('kill').args.job_id, 'job')
  assert.equal(task('send_input').name, '原始标题')
  const agent = card('invoke_subagent', { Role: 'worker', Prompt: 'go' })
  assert.equal(agent.name, 'subagent')
  assert.equal(agent.args.prompt, 'go')
  assert.deepEqual(card('send_message', { Recipient: 'worker', Message: 'hi' }).args, { target: 'worker', message: 'hi' })
  assert.equal(card('manage_subagents', { Action: 'list' }).name, 'list_agents')
  const stop = card('manage_subagents', { Action: 'kill', ConversationIds: ['a', 'b'] })
  assert.equal(stop.name, 'interrupt_agent')
  assert.deepEqual(stop.args.targets, ['a', 'b'])
  const mcp = card('call_mcp_tool', { CommandLine: 'pwd' }, 'ok', { title: 'run_command' })
  assert.equal(mcp.name, 'run_command')
  assert.deepEqual(mcp.args, { CommandLine: 'pwd' })
})
