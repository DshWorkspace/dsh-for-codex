import { createRequire } from 'node:module'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { createSecureServer } from 'node:http2'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { openAcpSettings } from '../acp-settings.mjs'
import { createAcpRuntime } from './routes.mjs'
import { acpFileLink } from './files.mjs'
import { identity, markdownModule, protocol, serviceBuild, serviceLocation, transportOptions } from './service-protocol.mjs'
import { AcpHostError, publicAcpError } from './errors.mjs'

// 独立进程没有插件加载器。通过 DSH 提供的安装位置复用宿主及 Web 组合自带的同版模块。
const host = createRequire(process.argv[3])
const { Context } = host('@deepseek-ai/cordis')
const { scrubbedParentEnv } = host('@deepseek-ai/dsh-subprocess')
const { LocalSubprocessRuntime } = host('@deepseek-ai/dsh-subprocess-local')
const { withFileLock } = host('@deepseek-ai/dsh-atomic-write')
const reference = host('@deepseek-ai/dsh-session-reference')
const web = createRequire(host.resolve('@deepseek-ai/dsh-web-app'))
const { formatSessionMarkdown } = web('@deepseek-ai/dsh-session-log-export')

const { formatAcpMarkdown } = await import(markdownModule.href)

function respond(stream, value) {
  stream.end(JSON.stringify({ value }) + '\n')
}

// 必须等调度器确认持久化完成才可发送。掉线时终止等待，重连只查同一个投递标识。
async function deliver(stream, schedule, signal) {
  const lines = createInterface({ input: stream })
  const input = lines[Symbol.asyncIterator]()
  try {
    const { id, text, pending, recover } = JSON.parse((await input.next()).value)
    const save = async value => {
      stream.write(JSON.stringify({ save: value !== undefined }) + '\n')
      if ((await input.next()).value !== 'saved') throw new AcpHostError('未能保存计划投递身份。', 503)
    }
    return await schedule.send(id, text, pending, recover, save, signal)
  } finally {
    lines.close()
  }
}

async function serve(profile, location) {
  const [psk, build] = await Promise.all([readFile(location.credential), serviceBuild()])
  if (psk.length !== 32) throw new Error('ACP 服务凭据无效。')
  const ctx = new Context()
  const referenceTools = { ...reference, render: (snapshot, agentId, context) =>
    formatAcpMarkdown(snapshot, agentId, formatSessionMarkdown, context) }
  // Profile 目录和 DSH_HOME 可以不同。按宿主实际的附件仓库核对重放，不能从 OpenCode 路径推断根目录。
  if (profile.home) {
    const { LocalAttachmentStore } = host('@deepseek-ai/dsh-attachment-local')
    const attachments = new LocalAttachmentStore(ctx, { dshHome: profile.home })
    referenceTools.fileLink = acpFileLink.bind(null, attachments)
  }
  const owner = new AbortController()
  const clients = new Set()
  const observers = new Set()
  const stopped = Promise.withResolvers()
  const server = createSecureServer({ ...transportOptions,
    pskCallback: (_, name) => name === identity ? psk : null })
  let revision = -1
  let requests = 0
  let retiring = false
  let draining = []
  let timer
  const runtime = createAcpRuntime([], owner.signal, new LocalSubprocessRuntime(ctx), undefined, referenceTools, () => {
    const next = runtime.drainingAgents()
    if (isDeepStrictEqual(next, draining)) return
    draining = next
    for (const stream of observers) stream.write(JSON.stringify(next) + '\n')
  }, { ...location, scrubbedParentEnv })
  const routes = new Map(runtime.routes.map(route => [route.path, route]))

  function idle() {
    clearTimeout(timer)
    if (owner.signal.aborted || clients.size) return
    timer = setTimeout(() => {
      if (requests || runtime.active) idle()
      else stopped.resolve()
    }, 5000)
  }

  async function dispatch(stream, path, signal) {
    const peer = stream.session
    if (path === '/schedule/send') {
      if (!peer.compatible || !peer.configured || retiring) throw new AcpHostError('ACP 定时投递不可用。', 503)
      return respond(stream, await deliver(stream, runtime.schedule, signal))
    }
    const input = await new Response(stream).json()
    signal.throwIfAborted()
    if (path === '/hello' && input.identity === identity) {
      // 只有本次探测连接且确实无工作时才能立即换代。忙碌的旧实例继续服务兼容客户端。
      if ((input.protocol !== protocol || input.build !== build) && clients.size === 1 && requests === 1 && !runtime.active) {
        retiring = true
        // 等客户端收到换代回执再释放进程锁。直接 destroy 会截掉 TLS 缓冲中的最后一帧。
        peer.once('close', stopped.resolve)
        peer.close()
      }
      peer.compatible = !retiring && input.protocol === protocol
      return respond(stream, { identity, protocol, id: location.id, retiring, inputIndex: true, indexedReplies: true })
    }
    if (!peer.compatible || retiring) throw new AcpHostError('ACP 服务协议不兼容。', 503)
    if (path === '/configure') {
      // 已保存的配置优先，旧插件迟到的同步不能把来源退回早期版本。
      const settings = await openAcpSettings(profile, input.agents)
      if (settings.revision >= revision) {
        runtime.setAgents(settings.agents)
        revision = settings.revision
      }
      peer.configured = true
      return respond(stream, draining)
    }
    if (!peer.configured) throw new AcpHostError('ACP 服务尚未同步来源。', 503)
    switch (path) {
      case '/draining':
        observers.add(stream)
        stream.once('close', () => observers.delete(stream))
        stream.write(JSON.stringify(draining) + '\n')
        return
      case '/input-index': return respond(stream, await runtime.inputs(input, signal))
      case '/workspace': return respond(stream, runtime.workspace(input.agentId, input.sessionId))
      case '/file': return respond(stream, runtime.lookupFile(input.agentId, input.sessionId, input.attachmentId, input.name))
      case '/schedule/validate':
        await runtime.schedule.validate(input.id, signal)
        return respond(stream)
      case '/schedule/outstanding': return respond(stream, await runtime.schedule.outstanding(input.id, input.messageId))
    }
    const route = routes.get(path)
    if (!route) throw new AcpHostError('未知的 ACP 操作。', 404)
    const [method] = route.methods
    const request = new Request('http://localhost' + path + input.search, {
      method, signal, body: method === 'POST' ? JSON.stringify(input.body) : undefined,
    })
    const response = await route.fetch(request, new Map(input.files))
    if (signal.aborted) return response.body?.cancel()
    stream.respond({ ':status': response.status, ...Object.fromEntries(response.headers) })
    if (response.body) await pipeline(response.body, stream, { signal })
    else stream.end()
  }

  server.on('session', peer => {
    clients.add(peer)
    clearTimeout(timer)
    peer.on('error', () => {})
    peer.once('close', () => { clients.delete(peer); idle() })
  })
  server.on('stream', (stream, headers) => {
    const waiter = new AbortController()
    stream.on('error', () => {})
    stream.once('close', () => waiter.abort())
    requests++
    void dispatch(stream, headers[':path'], waiter.signal).catch(error => {
      if (stream.destroyed) return
      if (stream.headersSent && headers[':path'] !== '/schedule/send') return stream.destroy()
      const failure = publicAcpError(error)
      if (!stream.headersSent) stream.respond({ ':status': failure.status, 'content-type': 'application/json' })
      stream.end(JSON.stringify({ error: failure.message, status: failure.status }) + '\n')
    }).finally(() => { requests-- })
  })
  server.once('error', stopped.reject)
  process.once('SIGTERM', stopped.resolve)
  process.once('SIGINT', stopped.resolve)
  try {
    // 只有持有进程锁的实例可以清理先前异常退出遗留的文件套接字。
    if (location.path.startsWith('/')) {
      const old = await lstat(location.path).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (old?.isSocket() && old.uid === process.getuid()) await unlink(location.path)
    }
    server.listen(location.path, idle)
    await stopped.promise
  } finally {
    server.close()
    for (const peer of clients) peer.destroy()
    clearTimeout(timer)
    owner.abort()
    await ctx.fiber.dispose()
  }
}

const profile = { dir: process.argv[2], home: process.argv[4] }
const location = await serviceLocation(profile)
await withFileLock(location.lock, () => serve(profile, location), { waitMs: 5000 })
