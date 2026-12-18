import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

/** Host 与浏览器目录缓存共享来源隔离规则，不向浏览器公开本机路径。 */
export function catalogCacheKey(endpoint) {
  const source = [process.platform, hostname(), process.env.WSL_DISTRO_NAME, endpoint]
  return createHash('sha256').update(JSON.stringify(source)).digest('hex')
}

export function catalogCachePath(directory, endpoint) {
  return join(directory, `catalog-${catalogCacheKey(endpoint)}.json`)
}

export async function readCatalogCache(path) {
  try {
    const cached = JSON.parse(await readFile(path, 'utf8'))
    if (Array.isArray(cached.projects) && Array.isArray(cached.threads)
      && cached.workspacePaths && typeof cached.workspacePaths === 'object') {
      return { ...cached, complete: true }
    }
  } catch {
    // 缓存缺失或损坏时，正常走 Codex 清单读取。
  }
  return null
}

/** 保存原生列表字段和 Codex 提供的预览，实时状态和各轮完整消息按需读取。 */
export async function saveCatalogCache(path, { projects, threads, workspacePaths }, signal) {
  const projection = {
    projects: projects.map(({ id, name, roots, createdAt, updatedAt, recencyAt }) => ({
      id, name, roots, createdAt, updatedAt, recencyAt,
    })),
    threads: threads.map(({ id, name, preview, cwd, projectId, createdAt, updatedAt, section, historyMode, source }) => ({
      id, name, preview, cwd, projectId, createdAt, updatedAt, section, historyMode, source,
    })),
    workspacePaths,
  }
  if (signal?.aborted) return
  // 缓存写入失败不会使可用的 Codex 列表读取失败。
  await writeFileAtomic(path, JSON.stringify(projection), { mode: 0o600, dirMode: 0o700 }).catch(() => {})
}
