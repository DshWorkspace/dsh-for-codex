import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { isJsonRequest, json, readJsonBody } from './json-route.mjs'
import { acpScopeIdentity } from '../shared/acp-files.js'
import { isLocalSessionId } from '../shared/local-session.js'

/** 草稿文件请求和路径补全均使用 Host 上已存在的绝对目录。 */
export async function isWorkspaceDirectory(cwd) {
  return isAbsolute(cwd) && (await stat(cwd).catch(() => null))?.isDirectory() === true
}

/** 旧协议只有 workspaceRoot。新协议不可把执行主机的同名路径当成本机目录。 */
export function localWorkspaceRoot(scope) {
  if (!scope?.roots) return scope?.workspaceRoot
  if (scope.roots.length === 1 && scope.roots[0].host.kind === 'local') return scope.roots[0].rootDir
}

/** 文件预览、候选与终端共用已确认的 ACP 会话目录，未知身份不退回其他来源。 */
export async function resolveAcpFileScope(sessionId, runtime) {
  const identity = acpScopeIdentity(sessionId)
  if (!identity || !runtime) return
  const workspaceRoot = await runtime.workspace(identity.agentId, identity.sessionId)
  if (workspaceRoot && isAbsolute(workspaceRoot)) return { sessionId, workspaceRoot }
}

/** 网页草稿的目录随文件请求传入，原生会话的目录由 Codex 提供。 */
export async function resolveWorkspaceFileScope(id, readWorkspace) {
  const separator = id.indexOf(':')
  const sessionId = separator < 0 ? id : id.slice(0, separator)
  if (!isLocalSessionId(sessionId)) {
    const workspaceRoot = await readWorkspace(id)
    if (workspaceRoot && isAbsolute(workspaceRoot)) return { sessionId: id, workspaceRoot }
    return
  }
  const cwd = separator < 0 ? '' : id.slice(separator + 1)
  if (await isWorkspaceDirectory(cwd)) return { sessionId, workspaceRoot: cwd }
}

async function inspectWorkspacePaths(paths, preserveLinkPath) {
  const children = new Map()
  const spellings = new Map()
  function directoryNames(path) {
    if (!children.has(path)) children.set(path, readdir(path).catch(() => []))
    return children.get(path)
  }

  function actualSpelling(path) {
    const parent = dirname(path)
    if (parent === path) return Promise.resolve(path)
    if (!spellings.has(path)) {
      spellings.set(path, actualSpelling(parent).then(async actualParent => {
        const name = basename(path)
        const entries = await directoryNames(actualParent)
        if (entries.includes(name)) return join(actualParent, name)
        const matches = entries.filter(entry => entry.toLowerCase() === name.toLowerCase())
        return join(actualParent, matches.length === 1 ? matches[0] : name)
      }))
    }
    return spellings.get(path)
  }

  return Promise.all([...new Set(paths)].map(async cwd => {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
    try {
      const [resolvedPath, identity] = await Promise.all([realpath(cwd), stat(cwd, { bigint: true })])
      if (!identity.isDirectory()) return { cwd, missing: true }
      const keepLink = preserveLinkPath && normalize(resolvedPath).toLowerCase() !== normalize(cwd).toLowerCase()
      // WSL 对 Windows 挂载目录的 realpath 可能沿用查询的大小写，从实际目录项读回名称。
      const display = await actualSpelling(keepLink ? cwd : resolvedPath)
      return { cwd, display, identity, resolvedPath }
    } catch (error) {
      // 确认已消失或断开的链接须撤销旧映射。权限和临时 I/O 故障仍保留上次结果。
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return { cwd, missing: true }
      return null
    }
  }))
}

/** 只有文件系统能证明是同一目录时，才折叠大小写不同的原生工作目录。 */
export async function resolveWorkspacePaths(paths) {
  const resolved = await inspectWorkspacePaths(paths, true)
  const representatives = new Map()
  const aliases = []
  for (const result of resolved) {
    if (!result || result.missing) continue
    const { cwd, display, identity } = result
    const key = identity.ino === 0n
      ? cwd
      : `${identity.dev}:${identity.ino}:${normalize(cwd).toLowerCase()}`
    if (!representatives.has(key)) representatives.set(key, display)
    const representative = representatives.get(key)
    if (representative !== cwd) aliases.push([cwd, representative])
  }
  return Object.fromEntries(aliases)
}

/** 聚合使用同一 Host 上的真实目录身份，原生工作区仍持有自己的路径。 */
export function createAggregateWorkspacePathsRoute() {
  return {
    path: '/api/aggregate/workspace-paths', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (!isJsonRequest(request)) return json({ error: '只接受 JSON 请求。' }, 415)
      const { paths } = await readJsonBody(request) ?? {}
      if (!Array.isArray(paths)) return json({ error: '缺少工作目录列表。' }, 400)
      const resolved = await inspectWorkspacePaths(paths, false)
      const aliases = await Promise.all(resolved.filter(Boolean).map(async ({ cwd, display, identity, resolvedPath, missing }) => {
        if (missing) return [cwd, null]
        if (display === resolvedPath || display === cwd) return [cwd, display]
        // 大小写替换只是目录项候选，只有设备和 inode 一致才采用。
        const candidate = await stat(display, { bigint: true }).catch(() => null)
        const sameDirectory = identity.ino !== 0n && candidate?.dev === identity.dev && candidate.ino === identity.ino
        return [cwd, sameDirectory ? display : resolvedPath]
      }))
      return json({ paths: Object.fromEntries(aliases) })
    },
  }
}
