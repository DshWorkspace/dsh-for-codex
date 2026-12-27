import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { buildAgyHub } from '../scripts/build-agy-hub.mjs'
import { localPort } from '../src/host/acp/antigravity-extension/launch.mjs'

test('单文件 agy-hub 只在成功启动局域网入口后更新本端口的私聊消息', {
  skip: process.platform !== 'linux', timeout: 15000,
}, async t => {
  await mkdir('.runtime', { recursive: true })
  const home = await mkdtemp(join(process.cwd(), '.runtime/agy-tg-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, 'bin')
  const config = join(home, 'agy-hub')
  const plugin = join(home, 'Telegram Link')
  await buildAgyHub(bin)
  await mkdir(config)
  await mkdir(join(plugin, 'lib'), { recursive: true })
  const port = await localPort()
  const origin = 'http://192.168.10.5:' + port
  await writeFile(join(config, port + '.origin'), origin)
  await writeFile(join(bin, 'agy'), `#!/usr/bin/env node
    if (process.env.MODE === 'failed') process.exit(2)
    const port = process.argv.find(arg => arg.startsWith('--hub-port=')).split('=')[1]
    console.log('http://localhost:' + port + '/#private-upstream')
    setInterval(() => {}, 1000)
  `, { mode: 0o700 })
  // 只提供双参数入口，Hub 不再读取配置或导入 Telegram 客户端。
  await writeFile(join(plugin, 'lib/index.js'), `
    export async function notifyStartupLink(...args) {
      console.log(JSON.stringify(args))
      if (process.env.MODE === 'error') throw new Error('private-bot ' + args[1])
      if (process.env.MODE === 'hang') await new Promise(() => setInterval(() => {}, 1000))
      if (process.env.MODE === 'warning') return 'Telegram Link 测试提示'
    }
  `)
  // 只给测试子进程模拟终端。记录线程退出后再断言，避免靠固定延时判断是否已通知。
  const preload = join(home, 'terminal.mjs')
  await writeFile(preload, `
    process.stdout.isTTY = true
    process.on('worker', worker => {
      console.log('started')
      worker.once('exit', () => console.log('finished'))
    })
  `)
  async function run(mode) {
    const localOnly = mode === 'local'
    const hubPort = localOnly ? await localPort() : port
    const child = spawn(process.execPath, ['--import', preload, join(bin, 'agy-hub'), '--hub-port=' + hubPort], {
      cwd: home, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: bin + ':' + process.env.PATH, MODE: mode },
    })
    const done = once(child, 'close')
    const stop = () => child.kill('SIGTERM')
    t.signal.addEventListener('abort', stop, { once: true })
    const lines = createInterface({ input: child.stdout })
    const ready = Promise.withResolvers()
    const links = [], calls = []
    let warnings = '', started = 0
    child.stderr.on('data', part => { warnings += part })
    lines.on('line', line => {
      if (line.startsWith('http:')) links.push(line)
      else if (line === 'started') started++
      else if (line === 'finished') ready.resolve()
      else calls.push(line)
      if (mode === 'hang' && calls.length || localOnly && links.length || mode === 'disabled' && links.length === 2) {
        ready.resolve()
      }
    })
    try {
      await Promise.race([ready.promise, done])
      if (mode !== 'failed') {
        assert.equal(links.length, localOnly ? 1 : 2)
        for (let i = 0; i < 2; i++) assert.equal((await fetch(links[0])).status, 200)
      }
    } finally {
      t.signal.removeEventListener('abort', stop)
      stop()
      await done
    }
    assert.equal(started, ['failed', 'local', 'disabled'].includes(mode) ? 0 : 1)
    assert.doesNotMatch(warnings, /private-|_dsh\/agy\/start|http:/)
    const expected = ['ok', 'error', 'warning', 'hang'].includes(mode) ? [['agy-hub:' + port, links[1]]] : []
    assert.deepEqual(calls.map(line => JSON.parse(line)), expected)
    if (mode === 'failed') {
      assert.equal(child.exitCode, 2)
      assert.equal(links.length, 0)
    } else if (mode === 'legacy') assert.match(warnings, /请更新 dsh-telegram-link/)
    else if (mode === 'warning') assert.match(warnings, /Telegram Link 测试提示/)
    else if (mode === 'error') assert.match(warnings, /Telegram Link 更新失败/)
    else assert.equal(warnings, '')
    if (mode !== 'ok') return
    assert.ok(links[1].startsWith(origin + '/_dsh/agy/start#'))
    return new URL(links[1]).hash
  }

  await run('disabled')
  await symlink(plugin, join(config, 'telegram-link'))
  const first = await run('ok')
  assert.ok(first)
  assert.notEqual(await run('ok'), first)
  for (const mode of ['failed', 'local', 'warning', 'error', 'hang']) await run(mode)
  await writeFile(join(plugin, 'lib/index.js'), 'export function updateStartupMessage() { throw new Error("legacy") }')
  await run('legacy')
})
