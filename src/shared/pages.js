/** 按原生顺序逐页交付。消费者取下一页时才发下一次请求。 */
export async function* iterateCodexPages(read, cursor) {
  const cursors = new Set()
  do {
    const page = await read(cursor)
    if (cursor != null) cursors.add(cursor)
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error('Codex 返回了重复的分页游标。')
    yield page
  } while (cursor)
}

export function mergePages(previous, next) {
  const unique = new Map()
  for (const entry of [...previous, ...next]) {
    if (!unique.has(entry.id)) unique.set(entry.id, entry)
  }
  return [...unique.values()]
}
