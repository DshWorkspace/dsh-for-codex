import { stat } from 'node:fs/promises'
import { isAcpSessionContext } from '../../../shared/acp-files.js'
import { skillMentions } from '../../skills.mjs'
import { AcpHostError } from '../errors.mjs'
import { openCodeContent, openCodeRequestId } from './history.mjs'

/** 编辑提交前和正常发送共用预检。能在本地发现的问题必须在原生回退前拒绝。 */
export async function prepareOpenCodeInput(content, commands) {
  let text = ''
  const files = []
  for (const block of content) {
    if (block.type === 'text') text += block.text
    else if (block.type === 'image') files.push({ uri: 'data:' + block.mimeType + ';base64,' + block.data })
    else if (block.type === 'resource_link') {
      // 只复用 Host 按会话核对过的上传；旧记录中的文件可能已经被清理。
      const url = new URL(block.uri)
      if (url.protocol !== 'file:' || !await stat(url).then(info => info.isFile(), () => false)) {
        throw new AcpHostError('原附件已不可用，请重新上传。', 409)
      }
      files.push({ uri: block.uri, name: block.name })
    } else if (isAcpSessionContext(block)) {
      files.push({ uri: 'data:text/plain;base64,' + Buffer.from(block.resource.text).toString('base64'),
        name: 'dsh-session.txt', description: block.resource.uri })
    } else throw new AcpHostError('OpenCode 不支持此附件。', 400)
  }
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text)
  const command = match && commands.find(row => row.name === match[1])
  if (command?.name === 'compact' && (match[2] || files.length)) {
    throw new AcpHostError('OpenCode 的压缩命令不接受参数或附件。', 400)
  }
  return { command, input: { text: command ? match[2] ?? '' : text, ...(files.length && { files }) } }
}

export function openCodeQueue(inbox, submitted, fileLink) {
  return inbox.filter(row => row.type === 'user').map(row => {
    const requestId = openCodeRequestId(row.id)
    return { itemId: row.id, requestId, delivery: row.delivery, content: openCodeContent(row.payload, submitted.get(requestId), fileLink) }
  })
}

/** 投递 ID 交给 OpenCode 去重。命令和技能只能来自本会话目录，计划任务始终发送普通文字。 */
export async function sendOpenCodeInput(client, record, entry, steer, options, signal, resume) {
  const { requestId, content } = entry
  const sessionID = record.info.sessionId
  const { input, command } = await prepareOpenCodeInput(content, entry.scheduled ? [] : options.availableCommands)
  if (command && !command.skill && resume === false) {
    throw new AcpHostError('请先继续或移除暂停的待发消息，再执行 OpenCode 命令。', 409)
  }
  if (!entry.scheduled) {
    const mentions = skillMentions(input.text, options.skills.keys())
    // 斜杠菜单仍可单独调用技能。正文的显式引用按编辑后的文本重新定位。
    const skills = command?.skill ? [{ id: options.skills.get(command.name) }] : []
    for (const [name, mention] of mentions) {
      if (name !== command?.name) skills.push({ id: options.skills.get(name), mention })
    }
    if (skills.length) input.skills = skills
  }
  const delivery = steer ? 'steer' : 'queue'
  const id = 'msg_dsh_' + requestId
  record.nativeInputs.set(requestId, content)
  try {
    if (command && !command.skill) {
      if (command.name === 'compact') return await client.session.compact({ sessionID, id, delivery }, { signal })
      return await client.session.command({ sessionID, name: command.name, delivery, ...input }, { signal })
    }
    // 已送达的消息不再包含 inbox.delivery。直接插话保留意图，便于重新打开后对齐轮次。
    const response = await client.session.prompt({ sessionID, id, delivery, ...input, ...(resume === false && { resume }),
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
