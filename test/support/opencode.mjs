import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { OpenCode } from '@opencode/client'
import { Service } from '@opencode/client/service'
import { openAcpSettings } from '../../src/host/acp-settings.mjs'
import { openAcpClient } from '../../src/host/acp/service-client.mjs'
import { serviceLocation } from '../../src/host/acp/service-protocol.mjs'
import { localPort } from '../../src/host/acp/antigravity-extension/launch.mjs'
import { acpRequests, assertProcessExited } from './acp-agent.mjs'
import { createLocalAttachmentStore } from './dsh-attachments.mjs'

const run = promisify(execFile)

/** 使用真实 CLI 和全新的服务、配置及数据库，模型和凭据只指向本次测试的回环端点。 */
export async function isolatedOpenCode(t, command) {
  const root = join(process.cwd(), '.runtime')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'oc-'))
  const cwd = join(dir, 'work')
  const env = {
    HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'), XDG_STATE_HOME: join(dir, 'state'), TMPDIR: dir,
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    OPENCODE_TEST_API_KEY: 'private-test-provider-key',
  }
  const config = join(env.XDG_CONFIG_HOME, 'opencode')
  const file = join(env.XDG_STATE_HOME, 'opencode', 'service.json')
  const port = await localPort()
  const url = 'http://127.0.0.1:' + port
  const requests = []
  let pause, nextTool, nextReply
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404)
      return res.end()
    }
    const input = await new Response(req).json()
    const reply = nextReply ?? 'native answer'
    nextReply = undefined
    const choice = { index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }
    const common = { id: 'local', model: 'probe', created: Math.trunc(Date.now() / 1000) }
    const usage = { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 }
    requests.push(input)
    if (!input.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ...common, object: 'chat.completion', choices: [choice], usage }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    function frame(delta, finish_reason = null) {
      res.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }], ...(finish_reason && { usage }) }) + '\n\n')
    }
    if (nextTool && input.tools?.some(tool => tool.function.name === nextTool.name)) {
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'local-call', type: 'function', function: nextTool }] })
      nextTool = undefined
      frame({}, 'tool_calls')
    } else {
      frame({ role: 'assistant', content: reply.slice(0, 6) })
      if (pause && input.tools?.length) await pause.promise
      frame({ content: reply.slice(6) })
      frame({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  const cli = (...args) => run(command, args, { cwd, env: { PATH: process.env.PATH, ...env } })
  async function stop() {
    const reg = JSON.parse(await readFile(file, 'utf8').catch(() => 'null'))
    if (!reg) return
    assert.equal(reg.url, url)
    await Service.stop({ file })
  }
  t.after(async () => {
    pause?.resolve()
    await stop()
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(cwd)
  await mkdir(config, { recursive: true })
  await run('git', ['init', '-q'], { cwd, env: { PATH: process.env.PATH, ...env } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(join(config, 'opencode.json'), JSON.stringify({
    update: 'disable', model: 'test-local/probe', small_model: 'test-local/probe',
    providers: { 'test-local': {
      name: 'Test Local', env: ['OPENCODE_TEST_API_KEY'], package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:' + server.address().port + '/v1' },
      models: { probe: { name: 'Local test' }, other: { name: 'Other' } },
    } },
  }))
  await cli('service', 'set', 'port', String(port))
  const agent = { id: 'fixture', name: 'OpenCode', connection: 'opencode', command, args: ['acp'], env }
  return {
    dir, cwd, agent, file, cli, stop, requests,
    reply(text) { nextReply = text },
    useTool(name, args) { nextTool = { name, arguments: JSON.stringify(args) } },
    pause() { pause = Promise.withResolvers() },
    resume() { pause?.resolve(); pause = undefined },
    async peer() {
      const endpoint = await Service.discover({ file })
      assert.equal(endpoint?.url, url)
      return OpenCode.make({ baseUrl: url, headers: Service.headers(endpoint) })
    },
  }
}

/** 独立的 ACP 服务可在测试中重启，OpenCode 和 DSH 附件仓库继续使用同一份隔离数据。 */
export async function setupOpenCode(t, command) {
  const agentId = 'fixture'
  const owners = []
  let location
  async function stopHost() {
    for (const owner of owners) owner.abort()
    const pid = location && await readFile(location.lock + '.lock', 'utf8').then(Number).catch(() => undefined)
    if (pid) {
      process.kill(pid, 'SIGTERM')
      await assertProcessExited(pid, 7000)
    }
  }
  t.after(stopHost)
  const fixture = await isolatedOpenCode(t, command)
  const { dir, cwd, agent } = fixture
  const profile = { dir: join(dir, 'profile'), home: dir, installAnchor: fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json')) }
  await mkdir(profile.dir)
  const attachments = await createLocalAttachmentStore(dir)
  location = await serviceLocation(profile)
  async function open() {
    const owner = new AbortController()
    owners.push(owner)
    const settings = await openAcpSettings(profile, [agent])
    const client = await openAcpClient(profile, settings, owner.signal, attachments, assert.fail)
    const api = acpRequests(t, client.routes, owner)
    const list = () => api.json('sessions', { agentId })
    const { capabilities, sessions } = await list()
    assert.equal(capabilities.opencode, true)
    assert.ok(!capabilities.agentHost)
    return { ...api, sessions, list, owner, schedule: client.schedule,
      observe: id => api.watch(id, agentId, AbortSignal.any([owner.signal, t.signal]), false, cwd) }
  }
  return { ...fixture, open, stopHost }
}
