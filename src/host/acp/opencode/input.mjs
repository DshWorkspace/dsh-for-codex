import { isAcpSessionContext } from '../../../shared/acp-files.js'
import { AcpHostError } from '../errors.mjs'
import { openCodeContent, openCodeRequestId } from './history.mjs'

/** 文件链接已由 Host 核对归属。会话引用独立附加，原生历史中的用户正文仍只包含引用。 */
function promptInput(content) {
  let text = ''
  const files = []
  for (const block of content) {
    if (block.type === 'text') text += block.text
    else if (block.type === 'image') files.push({ uri: 'data:' + block.mimeType + ';base64,' + block.data })
    else if (block.type === 'resource_link') files.push({ uri: block.uri, name: block.name })
    else if (isAcpSessionContext(block)) {
      files.push({ uri: 'data:text/plain;base64,' + Buffer.from(block.resource.text).toString('base64'),
        name: 'dsh-session.txt', description: block.resource.uri })
    } else throw new AcpHostError('OpenCode 不支持此附件。', 400)
  }
  return { text, ...(files.length && { files }) }
}

export function openCodeQueue(inbox, submitted) {
  return inbox.filter(row => row.type === 'user').map(row => {
    const requestId = openCodeRequestId(row.id)
    return { itemId: row.id, requestId, content: openCodeContent(row.payload, submitted.get(requestId)) }
  })
}

/** 投递 ID 交给 OpenCode 去重。命令和技能只能来自本会话目录，计划任务始终发送普通文字。 */
export async function sendOpenCodeInput(client, record, entry, steer, options, signal) {
  const { requestId, content } = entry
  const sessionID = record.info.sessionId
  const input = promptInput(content)
  const match = !entry.scheduled && /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(input.text)
  const command = match && options.availableCommands.find(row => row.name === match[1])
  if (command?.name === 'compact' && (match[2] || input.files)) {
    throw new AcpHostError('OpenCode 的压缩命令不接受参数或附件。', 400)
  }
  const delivery = steer ? 'steer' : 'queue'
  const id = 'msg_dsh_' + requestId
  record.nativeInputs.set(requestId, content)
  try {
    if (command) {
      input.text = match[2] ?? ''
      if (command.skill) input.skills = [{ id: options.skills.get(command.name) }]
      else if (command.name === 'compact') return await client.session.compact({ sessionID, id, delivery }, { signal })
      else return await client.session.command({ sessionID, name: command.name, delivery, ...input }, { signal })
    }
    // 已送达的消息不再包含 inbox.delivery。直接插话保留意图，便于重新打开后对齐轮次。
    const response = await client.session.prompt({ sessionID, id, delivery, ...input,
      ...(steer && { metadata: { 'dsh/steer': true } }) }, { signal })
    if (response.id !== id || response.sessionID !== sessionID) {
      throw new AcpHostError('OpenCode 未确认该条消息，请核对原生会话。', 409)
    }
    return response
  } catch (error) {
    // 只有明确拒绝才能放开原 ID。断线或收不到回执时保留身份，等待原生历史核对。
    if (['InvalidRequestError', 'UnauthorizedError', 'SessionNotFoundError', 'CommandNotFoundError'].includes(error._tag)) {
      record.nativeInputs.delete(requestId)
      throw new AcpHostError('OpenCode 拒绝接收本次输入，请核对会话和附件。', 409)
    }
    throw new AcpHostError('未能确认 OpenCode 是否接收消息，请核对会话和队列。', 409)
  }
}
