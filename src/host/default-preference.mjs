import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** 复用 Profile 默认设置的串行写入与原子替换，读取时等待当前写入完成。 */
export function createDefaultPreference(path, field) {
  let preference = null
  let writes = Promise.resolve()
  async function read() {
    if (!path) return preference
    const saved = await readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    return saved == null ? null : JSON.parse(saved)[field] ?? null
  }
  function writeValue(resolve) {
    const write = writes.then(async () => {
      const value = await resolve()
      if (path) await writeFileAtomic(path, JSON.stringify({ [field]: value }), { mode: 0o600, dirMode: 0o700 })
      preference = value
      return value
    })
    writes = write.catch(() => {})
    return write
  }
  return {
    async get() {
      await writes
      return read()
    },
    async set(value) {
      await writeValue(() => value)
    },
    update(change) {
      return writeValue(async () => change(await read()))
    },
  }
}
