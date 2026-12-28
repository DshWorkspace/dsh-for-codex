import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import pkg from '../package.json' with { type: 'json' }
import { localPort } from '../src/host/acp/antigravity-extension/launch.mjs'
import { assertProcessExited, fixtureAgent } from '../test/support/acp-agent.mjs'
import { taskMcp } from '../test/support/task-mcp.mjs'

const dsh = resolve(process.argv[2])
const run = promisify(execFile)

// 仅对模拟 App Server 操作。显式选模型还会在 MCP 子进程中写入私有偏好文件。
async function checkMcp(t, profile, directory, env) {
  const config = join(profile, 'node_modules', pkg.name, 'src/host/codex-task-tools-config.mjs')
  const { codexTaskToolsConfig } = await import(pathToFileURL(config))
  const mcp = await taskMcp(t, method => {
    if (method === 'thread/read') return { result: { thread: { id: 'target', status: { type: 'idle' } } } }
    if (method === 'turn/start') return { result: { turn: { id: 'test', status: 'completed' } } }
  }, { toolsConfig: codexTaskToolsConfig, env, prepare: () => directory, caller: { threadId: 'caller' } })
  const { result } = await mcp.request('tools/list', {})
  assert.deepEqual(result.tools.map(tool => tool.name).sort(), [
    'create_thread', 'fork_thread', 'list_archived_threads', 'list_threads', 'read_thread',
    'send_message_to_thread', 'set_thread_archived', 'set_thread_title', 'wait_threads',
  ])
  await mcp.call('send_message_to_thread', { threadId: 'target', prompt: 'test', model: 'manual' })
  const markers = join(directory, 'manual-models')
  const [file] = await readdir(markers)
  assert.deepEqual(JSON.parse(await readFile(join(markers, file), 'utf8')), { manual: true })
  assert.equal((await stat(join(markers, file))).mode & 0o777, 0o600)
}

async function checkAcp(t, profile, directory, env) {
  const agent = fixtureAgent(join(directory, 'agent.jsonl'))
  // 模拟 OpenCode 的禁用响应，只走启动探测，检查实际命令收到的环境。
  const probe = join(directory, 'probe.mjs')
  await writeFile(probe, `
    import { writeFileSync } from 'node:fs'
    writeFileSync('probe.json', JSON.stringify({
      ambient: 'ACP_FIXTURE_AMBIENT_TOKEN' in process.env, dsh: 'DSH_HOME' in process.env,
      explicit: process.env.EXPLICIT_TOKEN,
    }))
    console.log('true')
    process.exit(0)
  `)
  const agents = [
    { ...agent.configuration, id: 'mock' },
    { id: 'oc', name: 'OpenCode', connection: 'opencode', command: process.execPath,
      env: { NODE_OPTIONS: '--import=' + pathToFileURL(probe).href, EXPLICIT_TOKEN: 'test' } },
  ]
  await writeFile(join(directory, 'acp-settings.json'), JSON.stringify({ revision: 1, agents }))
  const port = await localPort()
  const origin = 'http://127.0.0.1:' + port
  // 让模拟 Agent 的 --eval 也只能从已安装的 Profile 加载 SDK。
  const web = spawn(dsh, ['--profile', 'web', '--no-open', '--port', String(port)], {
    cwd: profile, env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const closed = once(web, 'exit')
  t.after(async () => {
    web.kill()
    await closed
    const lock = join(directory, 'acp-service/owner.lock')
    if (existsSync(lock)) await assertProcessExited(Number(await readFile(lock, 'utf8')), 10_000)
  })
  const lines = createInterface({ input: web.stdout, signal: t.signal })
  for await (const line of lines) {
    const login = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+/)?.[0]
    if (!login || new URL(login).origin !== origin) continue
    const auth = await fetch(login, { redirect: 'manual', signal: t.signal })
    const cookie = auth.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const get = path => fetch(origin + '/api/acp/' + path, { headers: { cookie, origin }, signal: t.signal })
    const response = await get('sessions?agentId=mock')
    const body = await response.json()
    assert.equal(response.status, 200, body.error)
    assert.ok(body.sessions.some(session => session.sessionId === 'existing' && session.title === 'CLI session'))
    const watch = await get('watch?agentId=mock&sessionId=existing')
    assert.equal(watch.status, 200)
    const frames = watch.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
    let replay
    for await (const frame of frames) {
      const snapshot = JSON.parse(frame.data)
      assert.notEqual(snapshot.status, 'unavailable', snapshot.error)
      if (snapshot.status !== 'idle') continue
      replay = snapshot.log.map(entry => entry.update.content.text)
      break
    }
    assert.deepEqual(replay, ['previous prompt', 'previous answer'])
    const [started] = await agent.messages()
    assert.partialDeepStrictEqual(started, { method: 'spawn', ambientCredential: false, explicitCredential: true })
    assert.equal((await get('sessions?agentId=oc')).status, 409)
    assert.deepEqual(JSON.parse(await readFile(join(profile, 'probe.json'), 'utf8')),
      { ambient: false, dsh: false, explicit: 'test' })
    return
  }
  assert.fail('DSH Web 未输出本机登录地址')
}

for (const variant of ['', 'min-']) {
  const archive = pkg.name + '-' + variant + pkg.version + '.tgz'
  test(archive, { timeout: 180_000 }, async t => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'dsh-for-codex-'))
    const env = {
      HOME: join(root.path, 'home'), DSH_HOME: join(root.path, 'dsh'), CODEX_HOME: join(root.path, 'codex'),
      DSH_CODEX_SOCKET: join(root.path, 'mock.sock'), TMPDIR: root.path, PATH: process.env.PATH,
      ACP_FIXTURE_AMBIENT_TOKEN: 'test',
    }
    const profile = join(env.DSH_HOME, 'profiles/web')
    const directory = join(profile, 'dsh-codex')
    const manifest = join(profile, 'package.json')
    // 安装前确认上级目录没有开发依赖，否则裸导入的缺失会被掩盖。
    const paths = createRequire(manifest).resolve.paths(pkg.name)
    assert.ok(!paths.some(path => existsSync(join(path, '@deepseek-ai'))), '请将 TMPDIR 移到开发仓库外')
    await Promise.all([env.HOME, env.CODEX_HOME, directory].map(path => mkdir(path, { recursive: true })))
    const tarball = fileURLToPath(new URL('../artifacts/' + archive, import.meta.url))
    await run(dsh, ['plugin', '--profile', 'web', 'add', tarball, '--ignore-scripts'], { cwd: root.path, env, signal: t.signal })
    const installed = JSON.parse(await readFile(manifest, 'utf8'))
    const bundles = installed.dsh.profile.bundles
    assert.deepEqual(bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', pkg.name])
    if (variant) {
      // 名为 web 的 Profile 默认自带官方 Web 组合。极简包须能在 Base 上独立启动。
      installed.dsh.profile.bundles = bundles.filter(name => name !== '@deepseek-ai/dsh-web-app')
      await writeFile(manifest, JSON.stringify(installed))
    }
    await t.test('独立任务 MCP', { timeout: 12_000 }, child => checkMcp(child, profile, directory, env))
    await t.test('Web 经独立 ACP 服务读取模拟会话', { timeout: 35_000 }, child => checkAcp(child, profile, directory, env))
  })
}
