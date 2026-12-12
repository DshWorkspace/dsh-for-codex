/** 回退可以更换 rollout 文件。历史索引用当前文件的 ID，目录仍用原来的会话 ID。 */
export function historyProjectionId(thread) {
  const replacement = /(?:^|[\\/])rollout-[^\\/]*_([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl(?:\.zst)?$/i.exec(thread?.path)
  return replacement?.[1].toLowerCase() ?? thread?.id
}

/** 回放时只有摘要轮首输入的位置已知。首屏与补页必须采用同一规则。 */
export function replayTurn(turn) {
  if (turn.itemsView !== 'summary') return turn
  const first = turn.items?.[0]
  return { ...turn, items: first?.type === 'userMessage' ? [first] : [] }
}
