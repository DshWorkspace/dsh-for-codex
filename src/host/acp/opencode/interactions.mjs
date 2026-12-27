import { isDeepStrictEqual } from 'node:util'
import { AcpHostError } from '../errors.mjs'
import { acpInteraction } from '../interactions.mjs'
import { openCodeChanges } from './tools.mjs'

const active = new WeakMap()
const ended = () => new AcpHostError('此 OpenCode 请求已结束或已由其他客户端处理。', 409)

function permissionCard(client, item, signal) {
  const { sessionID, id: requestID, action, source, resources, save, message } = item
  const options = [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }]
  const rawInput = { resources }
  const details = [message, typeof item.metadata?.reason === 'string' && item.metadata.reason]
  // 保存范围可能比本次操作宽。只有服务明确给出范围时才提供持久化授权。
  if (save?.length) {
    rawInput.save = save
    details.push('始终允许会在本项目保存下方 save 中的规则，也可能放行其他匹配的待审批请求。')
    options.push({ optionId: 'always', name: '本项目始终允许', kind: 'allow_always' })
  }
  details.push('拒绝或取消也会拒绝同一条消息的其他待审批请求。')
  options.push({ optionId: 'deny', name: '拒绝', kind: 'reject_once' })
  const toolCallId = source ? source.messageID + ':' + source.id : requestID
  const toolCall = { toolCallId, title: 'OpenCode · ' + action, rawInput }
  if (action === 'edit') toolCall.content = openCodeChanges({}, item.metadata)
  const card = acpInteraction('session/request_permission', { toolCall, options, description: details.filter(Boolean).join(' ') })
  return { view: card.view, answer(id, submitted) {
    if (submitted !== undefined) throw new AcpHostError('请选择 OpenCode 提供的审批选项。', 400)
    const { optionId } = card.answer(id).outcome
    const decision = optionId === 'allow' ? 'once' : optionId === 'always' ? 'always' : 'reject'
    return client.permission.reply({ sessionID, requestID, decision }, { signal })
  } }
}

function nativeOnly(message = '此表单需要在 OpenCode 原生客户端处理。') {
  return { view: { form: { serverName: 'OpenCode', readOnly: true, message } },
    answer() { throw new AcpHostError(message, 409) } }
}

// OpenCode 的 question 工具允许在预设选项之外输入答案。DSH 已有的表单用独立文字框表示该选项。
function formCard(client, item, signal) {
  const { sessionID, id: formID, title, fields } = item
  const properties = new Map()
  const required = []
  const custom = new Map()
  for (const field of fields) {
    const { key, type, options, hidden, when, pattern, placeholder, custom: other, required: mandatory, ...schema } = field
    if (hidden || when?.length || type === 'external' || pattern != null || properties.has(key)) return nativeOnly()
    if (placeholder && !schema.description) schema.description = placeholder
    schema.type = type === 'multiselect' ? 'array' : type
    if (options) {
      const choices = options.map(({ value, label, description }) => ({ const: value, title: label, description }))
      if (type === 'multiselect') schema.items = { anyOf: choices }
      else schema.oneOf = choices
    }
    properties.set(key, schema)
    if (options && other) {
      let name = key + '_custom'
      while (fields.some(entry => entry.key === name) || properties.has(name)) name += '_'
      custom.set(key, { name, field })
      const multiple = type === 'multiselect'
      const extra = { type: 'string', title: '自定义回答',
        description: multiple ? '可与上面的选项一起提交。' : '请在上面的选项和自定义回答中任选一种。' }
      // 选项数量按合并后的原生答案校验。OpenCode 允许自定义值本身就是默认答案。
      if (multiple) delete schema.minItems
      if (field.default != null) {
        const known = new Set(options.map(option => option.value))
        const values = multiple ? field.default : [field.default]
        const others = values.filter(value => !known.has(value))
        if (others.length > 1) return nativeOnly()
        if (others.length) {
          extra.default = others[0]
          if (multiple) schema.default = values.filter(value => known.has(value))
          else delete schema.default
        }
      }
      properties.set(name, extra)
    } else if (mandatory) {
      required.push(key)
      if (type === 'string' && !options) schema.minLength = Math.max(1, schema.minLength ?? 0)
      if (type === 'multiselect') schema.minItems = Math.max(1, schema.minItems ?? 0)
    }
  }
  const card = acpInteraction('elicitation/create', { serverName: 'OpenCode', message: title, mode: 'form',
    requestedSchema: { type: 'object', properties: Object.fromEntries(properties), required } })
  if (card.view.form.error) return nativeOnly()
  return { view: card.view, answer(id, submitted) {
    if (!submitted) throw new AcpHostError('请选择 OpenCode 表单的操作。', 400)
    const result = card.answer(id, submitted)
    if (result.action !== 'accept') return client.session.form.cancel({ sessionID, formID }, { signal })
    const answer = Object.assign(Object.create(null), result.content)
    for (const [key, { name: extra, field }] of custom) {
      const text = answer[extra]
      delete answer[extra]
      if (text) {
        if (field.type === 'multiselect') {
          if (!answer[key]?.includes(text)) answer[key] = [...(answer[key] ?? []), text]
        } else {
          if (answer[key] != null) throw new AcpHostError('请在选项和自定义回答中任选一种。', 400)
          answer[key] = text
        }
      }
      const count = answer[key]?.length
      if ((field.required && !count) || count < field.minItems || count > field.maxItems) {
        throw new AcpHostError('请检查表单的必填项和选项数量。', 400)
      }
    }
    return client.session.form.reply({ sessionID, formID, answer }, { signal })
  } }
}

/** 一次原生附着共享同一份待答清单。SSE 重新拉取清单时保留正在提交的状态，旧卡片不能再次应答。 */
export async function openCodeInteractions(client, sessionID, signal, refresh, readOnly = false) {
  signal.throwIfAborted()
  const [permissions, forms] = await Promise.all([
    client.permission.list({ sessionID }, { signal }),
    client.session.form.list({ sessionID }, { signal }),
  ])
  signal.throwIfAborted()
  const previous = active.get(signal)
  const current = new Map()
  function include(item, project) {
    if (item.sessionID !== sessionID) return
    const requestId = item.id
    const existing = previous?.get(requestId)
    // 子会话没有写入权限，继续跟随请求的撤销，但不显示无法提交的应答按钮。
    const card = readOnly ? nativeOnly('子会话仅支持查看，请在 OpenCode 原生客户端处理此请求。') : project(client, item, signal)
    const view = { requestId, ...card.view }
    if (existing && isDeepStrictEqual(existing.view, view)) return current.set(requestId, existing)
    let sent = false
    const entry = { view, async answer(optionId, submitted) {
      if (signal.aborted || active.get(signal)?.get(requestId) !== entry) throw ended()
      if (sent) throw new AcpHostError('此 OpenCode 请求已提交。', 409)
      sent = true
      try {
        await card.answer(optionId, submitted)
      } catch (error) {
        if (['PermissionNotFoundError', 'FormNotFoundError', 'FormAlreadySettledError', 'SessionNotFoundError'].includes(error._tag)) {
          await refresh()
          throw ended()
        }
        sent = false
        if (error._tag === 'FormInvalidAnswerError') throw new AcpHostError('OpenCode 未接受表单，请检查填写内容。', 400)
        if (error instanceof AcpHostError) throw error
        throw new AcpHostError('未能确认 OpenCode 应答结果，请核对原生会话。', 503)
      }
      await refresh()
    } }
    current.set(requestId, entry)
  }
  for (const item of permissions) include(item, permissionCard)
  for (const item of forms) include(item, formCard)
  active.set(signal, current)
  return [...current.values()]
}
