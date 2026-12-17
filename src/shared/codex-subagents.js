/** 旧会话可能只在原生 source 中保存父线程。 */
export function subagentParentThreadId(thread) {
  return thread?.parentThreadId ?? thread?.source?.subAgent?.thread_spawn?.parent_thread_id
}

/** 发送侧把加密消息直接放在字符串参数中，没有收件的 encrypted_content 标记。 */
export function encryptedAgentPrompt(text) {
  return typeof text === 'string' && /^gAAAA[A-Za-z0-9_-]+=*$/u.test(text)
}
