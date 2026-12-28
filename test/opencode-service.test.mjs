import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { openCodeClient } from '../src/host/acp/opencode/service.mjs'

async function fixture(t) {
  const root = join(process.cwd(), '.runtime')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'oc-service-test-'))
  const state = join(dir, 'state')
  const file = join(state, 'opencode', 'service.json')
  await mkdir(join(state, 'opencode'), { recursive: true })
  let healthy = true
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/info') {
      res.statusCode = healthy ? 200 : 500
      return res.end(JSON.stringify({ pid: process.pid, version: '2.6.7' }))
    }
    res.end(JSON.stringify({ data: {}, cursor: {} }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const owner = new AbortController()
  t.after(async () => {
    owner.abort()
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  const url = 'http://127.0.0.1:' + server.address().port
  const registration = { pid: process.pid, url, version: '2.6.7', password: 'private' }
  const register = (address = url) => writeFile(file, JSON.stringify({ ...registration, url: address }), { mode: 0o600 })
  const script = join(dir, 'command.mjs')
  const commands = join(dir, 'commands')
  await writeFile(commands, '')
  // 在没有安装 OpenCode 的 CI 中也检查真实的 argv、来源环境和服务发现。
  await writeFile(script, `
    import { appendFileSync, writeFileSync } from 'node:fs'
    const args = process.argv.slice(1)
    appendFileSync(process.env.COMMANDS, JSON.stringify(args) + '\\n')
    if (args.at(-1) === 'start') writeFileSync(process.env.FILE, process.env.REGISTRATION)
    else console.log(process.env.DISABLED)
    process.exit(0)
  `)
  const config = { command: process.execPath, args: ['acp'], scrubbedParentEnv, env: {
    HOME: dir, XDG_STATE_HOME: state, NODE_OPTIONS: '--import=' + pathToFileURL(script).href,
    DISABLED: 'false', FILE: file, COMMANDS: commands, REGISTRATION: JSON.stringify(registration),
  } }
  return { register, requests, open: () => openCodeClient(config, owner.signal),
    commands: async () => (await readFile(commands, 'utf8')).split('\n').filter(Boolean).map(line => {
      const [name, ...args] = JSON.parse(line)
      return [name.split(/[\\/]/).at(-1), ...args]
    }),
    disable: () => { config.env.DISABLED = 'true' }, fail: () => { healthy = false } }
}

test('OpenCode 缺少注册才按来源启动，已有后台仅发现且请求使用其认证', async t => {
  const probe = await fixture(t)
  const client = await probe.open()
  await client.session.active()
  await probe.open()
  assert.deepEqual(await probe.commands(), [['service', 'get', 'disabled'], ['service', 'start']])
  assert.ok(probe.requests.find(row => row.url === '/api/session/active'))
  assert.ok(probe.requests.every(row => row.auth === 'Basic ' + Buffer.from('opencode:private').toString('base64')))
  assert.doesNotMatch(JSON.stringify(client), /private/)
})

test('OpenCode 自动启动尊重禁用设置，手工已启动的同一注册仍可读取', async t => {
  const probe = await fixture(t)
  probe.disable()
  await assert.rejects(probe.open(), { status: 409 })
  await assert.rejects(probe.open(), { status: 409 })
  await probe.register()
  await probe.open()
  assert.deepEqual(await probe.commands(), [['service', 'get', 'disabled']])
})

test('OpenCode 无法探活已登记进程时不替换服务，也不连接外部地址', async t => {
  const probe = await fixture(t)
  await probe.register('http://192.0.2.1')
  await assert.rejects(probe.open(), { status: 503 })
  assert.equal(probe.requests.length, 0)
  await probe.register()
  probe.fail()
  await assert.rejects(probe.open(), { status: 503 })
  assert.equal(probe.requests.length, 1)
  assert.deepEqual(await probe.commands(), [])
})
