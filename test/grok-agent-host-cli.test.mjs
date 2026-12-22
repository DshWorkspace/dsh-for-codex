import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { openAcpSettings } from '../src/host/acp-settings.mjs'
import { openAcpClient } from '../src/host/acp/service-client.mjs'
import { serviceLocation } from '../src/host/acp/service-protocol.mjs'
import { acpHistoryTurns } from '../src/shared/acp-history.js'
import { acpProjections } from '../src/client/native-acp/projections.js'
import { acpRequests, assertProcessExited, prompt } from './support/acp-agent.mjs'

const command = process.env.DSH_GROK_TEST_BIN
const agentId = 'fixture'

// 明确指定 Grok Build 2 安装后才运行。真实 CLI、独立服务和原生存储，模型仅使用回环 HTTP。
test('Grok Agent Host 跨 Web 重启保留审批和队列，历史重开、按轮分支和对话回退不更改工作文件',
  { skip: !command, timeout: 75000 }, async t => {
    const base = join(process.cwd(), '.runtime')
    await mkdir(base, { recursive: true })
    const dir = await mkdtemp(join(base, 'g-'))
    const cwd = join(dir, 'work')
    const home = join(dir, '.grok')
    await mkdir(cwd)
    await mkdir(home)
    const file = join(cwd, 'approved.txt')
    const profile = { dir, installAnchor: fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json')) }
    const location = await serviceLocation(profile)
    const clients = []
    const writeFileCall = path => ({ name: 'Write', arguments: JSON.stringify({ path, contents: 'accepted' }) })
    const titlePrompts = []
    let nextCall = writeFileCall(file)
    let pauseReply
    let searches = 0
    const server = createServer(async (req, res) => {
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'local-probe', object: 'model' }] }))
      if (req.url === '/v1/responses') searches++
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end() }
      const input = await new Response(req).json()
      let tool
      if (input.tools?.some(entry => entry.function?.name === 'session_title')) {
        titlePrompts.push(input.messages.at(-1).content)
        tool = { name: 'session_title', arguments: JSON.stringify({ session_title: 'Grok 自动标题' }) }
      } else if (nextCall && input.tools?.some(entry => entry.function?.name === nextCall.name)) {
        tool = nextCall
        nextCall = undefined
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const deltas = tool ? [{ tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: tool }] }]
        : [{ content: 'native' }, { content: ' answer' }]
      for (const delta of [...deltas, null]) {
        const choice = { index: 0, delta: delta ?? {}, finish_reason: delta ? null : tool ? 'tool_calls' : 'stop' }
        res.write('data: ' + JSON.stringify({ id: 'mock', model: 'local-probe', object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), choices: [choice] }) + '\n\n')
        if (delta?.content === 'native' && pauseReply) await pauseReply.promise
        await delay(45)
      }
      res.write('data: ' + JSON.stringify({ id: 'mock', model: 'local-probe', object: 'chat.completion.chunk', choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30 } },
      }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const pid = () => readFile(location.lock + '.lock', 'utf8').then(Number)
    async function stop() {
      for (const client of clients) client.abort()
      const processId = await pid().catch(() => undefined)
      if (processId) {
        process.kill(processId, 'SIGTERM')
        await assertProcessExited(processId, 7000)
      }
    }
    t.after(async () => {
      await stop()
      server.close()
      await rm(dir, { recursive: true, force: true })
    })
    const url = 'http://127.0.0.1:' + server.address().port + '/v1'
    await writeFile(join(home, 'config.toml'), [
      '[cli]', 'auto_update=false', '[models]', 'default="local-probe"', 'remote_fetch=false', 'web_search="local-search"',
      'session_summary="local-probe"',
      '[model.local-search]', 'model="local-search"', 'base_url="' + url + '"', 'api_backend="responses"', 'api_key="dummy"',
      '[model.local-probe]', 'model="local-probe"', 'base_url="' + url + '"', 'api_backend="chat_completions"',
      'api_key="dummy"', 'context_window=128000', '[ui]', 'permission_mode="ask"',
    ].join('\n'))
    const agent = { id: agentId, command, name: 'Grok', connection: 'agent-host', env: {
      HOME: dir, GROK_HOME: home, TMPDIR: dir, GROK_DISABLE_AUTOUPDATER: '1', GROK_DEFAULT_MODEL: 'local-probe',
      GROK_MODELS_BASE_URL: url, GROK_XAI_API_BASE_URL: url, XAI_API_KEY: 'dummy',
      HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    } }
    async function open() {
      const owner = new AbortController()
      clients.push(owner)
      const settings = await openAcpSettings(profile, [agent])
      const client = await openAcpClient(profile, settings, owner.signal, undefined, assert.fail)
      const api = acpRequests(t, client.routes, owner)
      const { capabilities } = await api.json('sessions', { agentId })
      assert.equal(capabilities.agentHost, true)
      return { ...api, owner, capabilities, schedule: client.schedule }
    }
    const first = await open()
    const { session: { sessionId } } = await first.action({ action: 'new', cwd })
    const original = await first.watch(sessionId, agentId, first.owner.signal, false, cwd)
    const submitted = prompt(sessionId, randomUUID(), 'create the file')
    await first.action(submitted)
    const waiting = await original(state => state.permissions.length > 0)
    const requestId = waiting.permissions[0].requestId
    await first.action({ action: 'config', sessionId, configId: 'mode', value: 'plan' })
    await first.action(prompt(sessionId, randomUUID(), 'follow-up'))
    const queued = await original(state => state.queue.length > 0)
    // 等待审批时原生插话会退回排队。保留原排队身份，重连后也只能投递一次。
    await first.action({ action: 'queue', sessionId, itemId: queued.queue[0].itemId, change: { kind: 'steer' } })
    const service = await pid()
    first.owner.abort()
    await delay(5200)
    const second = await open()
    assert.equal(await pid(), service)
    const next = await second.watch(sessionId, agentId, second.owner.signal, false, cwd)
    const resumed = await next(state => state.permissions.length > 0)
    assert.equal(resumed.permissions[0].requestId, requestId)
    assert.equal(resumed.queue.length, 1)
    assert.equal(resumed.queue[0].turnId, queued.queue[0].turnId)
    assert.ok(!resumed.queue[0].held)
    assert.equal(resumed.queue[0].requestId, queued.queue[0].requestId)
    await second.action(submitted)
    await second.action({ action: 'permission', sessionId, requestId, optionId: 'allow' })
    const settled = await next(state => state.status === 'idle' && state.log.filter(item => item.before).length === 2
      && Object.keys(state.grokMetrics ?? {}).length === 2)
    // 第一轮调用工具后再答复，第二轮直接答复。整轮速度应包含三次调用的全部输出。
    const { codexStats, tokenUsage, codexTurnEnvironments } = acpProjections(settled)
    assert.equal(codexStats.calls, 3)
    assert.equal(codexStats.ttftTurns, 2)
    assert.ok(codexStats.ttftMs > 0 && codexStats.ttftMs < codexStats.durationMs)
    assert.equal(codexTurnEnvironments.get('1').model, 'local-probe')
    assert.equal(codexTurnEnvironments.get('1').approvalPolicy, 'ask')
    assert.equal(codexTurnEnvironments.get('2').cwd, cwd)
    assert.equal(codexTurnEnvironments.get('2').workMode, 'plan')
    assert.equal(codexStats.byTurn.get('1').usage.outputTokens, 40)
    assert.equal(codexStats.byTurn.get('2').usage.outputTokens, 20)
    assert.equal(codexStats.timedTokens, 60)
    assert.equal(tokenUsage.cacheReadTokens, 90)
    assert.equal(tokenUsage.totalTokens, 360)
    assert.equal(await readFile(file, 'utf8'), 'accepted')
    const draft = (await second.action({ action: 'new', cwd })).session
    await stop()
    const third = await open()
    const directory = await third.json('sessions', { agentId })
    assert.equal(titlePrompts.length, 1)
    assert.match(JSON.stringify(titlePrompts[0]), /create the file/u)
    assert.equal(directory.sessions.find(row => row.sessionId === sessionId).title, 'Grok 自动标题')
    assert.deepEqual(directory.sessions.filter(row => row.blank).map(row => row.sessionId), [draft.sessionId])
    const reloaded = await third.watch(sessionId, agentId, third.owner.signal, false, cwd)
    const snapshot = await reloaded(state => state.status === 'idle')
    assert.deepEqual(acpProjections(snapshot).codexTurnEnvironments.get('1'), { cwd })
    assert.deepEqual(acpProjections(snapshot).codexTurnEnvironments.get('2'), { cwd, workMode: 'plan' })
    const turns = acpHistoryTurns(snapshot.log, third.capabilities)
    assert.deepEqual(turns.map(turn => turn.content[0].text), ['create the file', 'follow-up'])
    assert.deepEqual(turns.map(turn => turn.answered), [true, true])
    const fork = await third.action({ action: 'fork', sessionId, turn: 0, turnCount: 2, anchor: turns[0].fork })
    assert.notEqual(fork.session.sessionId, sessionId)
    const branch = await third.watch(fork.session.sessionId, agentId, third.owner.signal, false, cwd)
    const child = await branch(state => state.status === 'idle')
    assert.deepEqual(acpHistoryTurns(child.log).map(turn => turn.content[0].text), ['create the file'])
    await third.action({ action: 'rewind', sessionId, turn: 1, turnCount: 2, anchor: turns[1].rewind })
    await reloaded(state => acpHistoryTurns(state.log).length === 1)
    assert.equal(await readFile(file, 'utf8'), 'accepted')
    const target = 'acp:fixture:' + sessionId
    const pending = { messageId: randomUUID(), targetSessionId: target }
    const stored = []
    await third.schedule.send(target, 'resume', pending, false, async value => stored.push(value), t.signal)
    assert.deepEqual(stored, [pending])
    await third.schedule.send(target, 'resume', pending, true, assert.fail, t.signal)
    const final = await reloaded(state => state.status === 'idle' && state.log.filter(item => item.before).length === 2)
    assert.deepEqual(acpHistoryTurns(final.log).map(turn => turn.content[0].text), ['create the file', 'resume'])

    const restored = await third.watch(draft.sessionId, agentId, third.owner.signal, false, cwd)
    const firstId = randomUUID()
    await third.action(prompt(draft.sessionId, firstId, 'first message'))
    await restored(state => state.status === 'idle' && state.log.some(item => item.before))
    const submittedDraft = (await third.json('sessions', { agentId })).sessions.find(row => row.sessionId === draft.sessionId)
    assert.equal(submittedDraft.blank, false)
    assert.equal(submittedDraft.firstPromptId, firstId)

    // 暂停流式正文，确保两个入口都在同一个运行中的轮次内投递，再放行模型。
    const direct = { ...prompt(draft.sessionId, randomUUID(), 'direct steer'), mode: 'steer' }
    const queuedSteer = prompt(draft.sessionId, randomUUID(), 'queued steer')
    pauseReply = Promise.withResolvers()
    try {
      await third.action(prompt(draft.sessionId, randomUUID(), 'keep working'))
      await restored(state => state.log.at(-1)?.update?.content?.text === 'native')
      await third.action(direct)
      await third.action(queuedSteer)
      const pending = await restored(state => state.queue.some(row => row.requestId === queuedSteer.requestId))
      await third.action({ action: 'queue', sessionId: draft.sessionId,
        itemId: pending.queue[0].itemId, change: { kind: 'steer' } })
    } finally {
      pauseReply.resolve()
      pauseReply = undefined
    }
    function checkSteers({ log, queue }) {
      const inputs = log.filter(entry => entry.kind === 'prompt' || entry.kind === 'steer')
      assert.deepEqual(inputs.map(entry => entry.kind), ['prompt', 'prompt', 'steer', 'steer'])
      assert.deepEqual(inputs.slice(2).map(entry => entry.requestId), [direct.requestId, queuedSteer.requestId])
      assert.ok(inputs[1].nativeTurn)
      assert.ok(inputs.slice(2).every(entry => entry.nativeTurn === inputs[1].nativeTurn))
      assert.deepEqual(log.filter(entry => entry.kind === 'done').map(entry => entry.stopReason), ['end_turn', 'end_turn'])
      assert.equal(queue.length, 0)
    }
    const completed = await restored(state => state.status === 'idle' && state.log.filter(item => item.kind === 'done').length >= 2)
    checkSteers(completed)
    const hasAnchors = state => state.log.filter(item => item.kind === 'prompt' && item.before).length === 2
    const anchored = hasAnchors(completed) ? completed : await restored(hasAnchors)
    const rewind = acpHistoryTurns(anchored.log)[1].rewind

    // 每次写一个新文件，避免复用旧工具调用或同一文件已授予的权限。
    const { session } = await third.action({ action: 'new', cwd })
    const observe = await third.watch(session.sessionId, agentId, third.owner.signal, false, cwd)
    const write = async (value, path, count) => {
      await third.action({ action: 'config', sessionId: session.sessionId, configId: 'grok-approval', value })
      nextCall = writeFileCall(path)
      await third.action(prompt(session.sessionId, randomUUID(), 'write ' + value))
      const result = await observe(state => state.permissions.length || state.status === 'idle'
        && state.log.filter(item => item.before).length === count)
      const approval = result.configOptions.find(item => item.id === 'grok-approval')
      assert.equal(approval.confirmed, true)
      assert.equal(approval.currentValue, value)
      return result.permissions
    }
    const automatic = join(cwd, 'automatic.txt')
    assert.deepEqual(await write('always-approve', automatic, 1), [])
    assert.equal(await readFile(automatic, 'utf8'), 'accepted')
    const manual = join(cwd, 'manual.txt')
    const [request] = await write('ask', manual, 2)
    assert.ok(request)
    await third.action({ action: 'permission', sessionId: session.sessionId, requestId: request.requestId, optionId: 'deny' })
    await observe(state => state.status === 'idle')
    await assert.rejects(readFile(manual), { code: 'ENOENT' })

    // WebSearch 在原生端走 interactionQuery。取消必须真正撤卡并停止本轮，不能触发搜索。
    const web = (await third.action({ action: 'new', cwd })).session
    const search = await third.watch(web.sessionId, agentId, third.owner.signal, false, cwd)
    nextCall = { name: 'WebSearch', arguments: JSON.stringify({ search_term: 'local test query' }) }
    await third.action(prompt(web.sessionId, randomUUID(), 'search'))
    const { permissions: [approval] } = await search(state => state.permissions.length || state.log.some(item => item.kind === 'done'))
    assert.equal(approval?.toolCall?.rawInput.query, 'local test query')
    await third.action({ action: 'permission', sessionId: web.sessionId, requestId: approval.requestId })
    const cancelled = await search(state => state.status === 'idle' && !state.permissions.length)
    assert.equal(cancelled.log.at(-1).stopReason, 'cancelled')
    assert.equal(searches, 0)
    await stop()
    const fourth = await open()
    const replay = await fourth.watch(draft.sessionId, agentId, fourth.owner.signal, false, cwd)
    const reopened = await replay(state => state.status === 'idle')
    checkSteers(reopened)
    assert.deepEqual(acpHistoryTurns(reopened.log)[1].rewind, rewind)
    const playback = await fourth.watch(web.sessionId, agentId, fourth.owner.signal, false, cwd)
    const history = await playback(state => state.status === 'idle')
    const call = history.log.find(item => item.update?.toolCallId === approval.toolCall.toolCallId)
    assert.equal(call?.update.rawInput.query, 'local test query')
    assert.equal(call.update.status, 'failed')
    assert.ok(call.update.rawOutput)
  })
