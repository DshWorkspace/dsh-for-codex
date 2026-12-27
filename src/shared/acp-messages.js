/** v2 的完整消息可以嵌套 content，分片则直接携带单个内容块。 */
export function acpContentParts(entry) {
  if (entry.content) return entry.content
  const part = entry.update?.content
  if (Array.isArray(part)) return part.map(item => item.type === 'content' ? item.content : item)
  return part ? [part] : []
}

// 保留分片之间的空白，便于搜索定位。只在对比原生回复时由调用者去掉首尾空白。
export function acpMessageText(blocks) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('')
}

export function appendAcpText(blocks, type, text) {
  const last = blocks.at(-1)
  if (last?.type === type) last.text += text
  else blocks.push({ type, text })
}

/** 原生回显可能先于网页插话回执。先收集同批提交，避免回显重复分隔正文。 */
export function collectAcpSteers(sent, log, from, end = log.length) {
  for (let i = from; i < end; i++) if (log[i].kind === 'steer') sent.add(log[i].requestId)
}

/** 各版本的子会话通知共用一个工具位置，更新与结束都回到首次出现的条目。 */
export function acpSubagentId(update) {
  switch (update?.sessionUpdate) {
    case 'subagent_update':
    case 'subagent_spawned':
    case 'subagent_finished':
    case 'subagent_state_update':
      return update.subagentSessionId ?? update.subagent_id ?? update.sessionId
  }
}

/** 这些独立条目分隔无 ID 的正文，不能把两侧的文字拼成一次回复。 */
export function acpStandaloneItem({ time, update }, position, sent) {
  switch (update?.sessionUpdate) {
    case 'interjection':
      if (!sent.has(update.interjectionId) && update.text) {
        return { kind: 'user', time, position, steer: true, blocks: [{ type: 'text', text: update.text }] }
      }
      break
    case 'diff_review':
      return { kind: 'tool', time, updatedAt: time,
        call: { ...update, title: 'Review', toolCallId: 'changes:' + position, status: 'completed' } }
    case 'plan_kept':
      return { kind: 'assistant', time, plan: true, blocks: [{ type: 'text', text: update.content }] }
    case 'plan_update':
      if (update.plan?.type === 'markdown') {
        return { kind: 'assistant', time, plan: true, blocks: [{ type: 'text', text: update.plan.content }] }
      }
      break
    case 'compaction_update':
    case 'auto_compact_started':
    case 'auto_compact_completed':
      return { kind: 'compact', time, start: update.sessionUpdate === 'auto_compact_started' || update.status === 'started',
        ...(typeof update.error === 'string' && { error: update.error }) }
  }
}

/** Grok 历史可能只有完成回执。首次出现的调用占一个位置，此后的更新留在原位，后台回执可跨轮。 */
export function mergeAcpTool(items, tools, { time, update, replay }, backgroundTools) {
  const { toolCallId: id, sessionUpdate: kind } = update
  let item = tools.get(id)
  if (!item && kind === 'tool_call_update') item = backgroundTools.get(id)
  if (item) {
    const meta = { ...item.call._meta, ...update._meta }
    Object.assign(item.call, update, { _meta: meta })
    item.updatedAt = time
  } else {
    item = { kind: 'tool', time, updatedAt: time, call: { ...update }, timed: !replay && kind === 'tool_call' }
    items.push(item)
    tools.set(id, item)
  }
  if (item.call.status === 'in_progress' && item.call.rawInput?.run_in_background && item.call.rawOutput) {
    backgroundTools.set(id, item)
  } else backgroundTools.delete(id)
  return item
}

/**
 * 同轮内按角色和原生消息 ID 找回首个分片。完整消息替换预览，位置仍指向首次输出。
 * 无 ID 的推理与回答共用相邻的助手节点，调用计时以第一段回答为准。
 */
export function mergeAcpMessage(items, messages, entry, position, blocks) {
  const { sessionUpdate: kind, messageId } = entry.update
  const role = kind.startsWith('user_') ? 'user' : 'assistant'
  const key = messageId && kind.replace(/_chunk$/, '') + ':' + messageId
  let item = key && messages.get(key)
  if (!item) {
    const previous = items.at(-1)
    item = !key && previous?.kind === role && !previous.plan ? previous
      : { kind: role, time: entry.time, position, blocks: [] }
    if (item !== previous) items.push(item)
    if (key) messages.set(key, item)
  }
  const thought = kind.startsWith('agent_thought')
  // 无 ID 时推理和答复会交错在同一项里，完整消息只替换本类型的预览，保留另一类及原顺序。
  let suffix
  if (!kind.endsWith('_chunk')) {
    const same = block => (block.type === 'reasoning') === thought
    const start = item.blocks.findIndex(same)
    if (start >= 0) suffix = item.blocks.splice(start).filter(block => !same(block))
  }
  if (kind.startsWith('agent_message')) item.answerPosition ??= position
  for (const block of blocks) {
    if (block.type === 'text') appendAcpText(item.blocks, thought ? 'reasoning' : 'text', block.text)
    else item.blocks.push(block)
  }
  if (suffix?.length) item.blocks.push(...suffix)
  return item
}
