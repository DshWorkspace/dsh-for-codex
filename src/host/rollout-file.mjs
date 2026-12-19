import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'

/** Codex 压缩后索引仍可指向原路径。续聊时普通日志可能先于压缩副本的删除出现。 */
export function rolloutPaths(path) {
  const plain = path.endsWith('.jsonl.zst') ? path.slice(0, -4) : path
  return plain.endsWith('.jsonl') ? [plain, plain + '.zst'] : [plain]
}

// 图片索引使用解压后的字节位置。只保留目标行，读过行尾就停止解压。
async function* imageRange(stream, start, end) {
  let offset = 0
  for await (const chunk of stream) {
    if (offset + chunk.length > start) {
      yield chunk.subarray(Math.max(0, start - offset), end + 1 - offset)
    }
    offset += chunk.length
    if (offset > end) return
  }
}

/** 统计与图片共用同一文件选择和解码方式。调用方在读完或取消后关闭文件。 */
export async function openRollout(path, signal) {
  const [plain, archive] = rolloutPaths(path)
  let compressed = false
  const file = await open(plain, 'r').catch(error => {
    if (!archive || error.code !== 'ENOENT') throw error
    compressed = true
    return open(archive, 'r')
  })
  function read(start = 0, end) {
    signal.throwIfAborted()
    if (!compressed) return file.createReadStream({ start, end, autoClose: false, signal })
    const input = file.createReadStream({ autoClose: false, signal })
    // pipeline 联动源和解压器的取消与错误，调用方从末端异步迭代器接收读取错误。
    const decoded = pipeline(input, createZstdDecompress({ chunkSize: 64 * 1024 }), () => {})
    return end == null ? decoded : imageRange(decoded, start, end)
  }
  return { file, compressed, read }
}
