import { asyncQuestionItemId, questionReplies } from '../../shared/question-replies.js'

/** 题面、选项和进度标题按原文展示，不能让标点改变 Markdown 结构。 */
export function markdownLiteral(text) {
  // DSH 把反斜杠加圆括号或方括号解释为公式。圆括号可直接展示，方括号用字符引用避免形成链接。
  return text.replace(/[\\`*_{}#+\-.!|><]/g, '\\$&')
    .replaceAll('[', '&#91;').replaceAll(']', '&#93;')
}

export function questionMarkdown(questions) {
  return questions.map(({ title, options }) => {
    const line = `**${markdownLiteral(title)}**`
    if (!options?.length) return line
    return `${line}\n\n${options.map(option => `- ${markdownLiteral(option)}`).join('\n')}`
  }).join('\n\n')
}

/** 这两种原生条目可能改变待答面板或已答记录。 */
export function questionItem(item) {
  return item?.type === 'userMessage' || (item?.type === 'agentMessage' && item.questions?.length)
}

/** 待答卡和历史工具参数共用题目身份、选项顺序和标签。 */
export function asyncQuestionItems(item) {
  return item.questions.map(({ title, options }, index) => ({
    id: asyncQuestionItemId(item.id, index), index, question: title, options: options?.map(label => ({ label })),
  }))
}

/** 只保留与问答有关的原生条目，跨轮补齐选项时无需重读普通消息和工具输出。 */
export function turnQuestions(turn) {
  const records = []
  for (const item of turn.items) {
    if (item.type === 'agentMessage' && item.questions?.length) {
      records.push({ item, questions: asyncQuestionItems(item) })
    } else if (item.type === 'userMessage') {
      const replies = questionReplies(item.content)
      if (replies) records.push({ item, replies, turnId: turn.id })
    }
  }
  return records
}

/** Codex 只记录答复文本。与原题选项完全一致时，按 DSH 的已选标签回显。 */
export function questionReplyContent(replies, sources) {
  const questions = replies.map(({ questionItemId, question }, index) => {
    const matches = sources?.get(questionItemId)?.filter(entry => entry.question === question)
    const options = matches?.length === 1 ? matches[0].options : undefined
    return { id: String(index), question, questionItemId, ...(options?.length && { options }) }
  })
  const answers = replies.map(({ answer }, index) => {
    const { id, options } = questions[index]
    return options?.some(option => option.label === answer) ? { id, selected: [answer] } : { id, selected: [], custom: answer }
  })
  return { questions, answers }
}

/** 异步答复可跨轮或先于原题加载。旧版桌面端只给条目 ID，限于该条目内唯一匹配的题面。 */
export function projectQuestionHistory(recordsByTurn) {
  const sources = new Map()
  const history = new Map()
  for (const records of recordsByTurn) {
    for (const { item, questions } of records) {
      if (!questions) continue
      sources.set(item.id, questions)
      for (const question of questions) sources.set(question.id, [question])
    }
  }
  for (const records of recordsByTurn) {
    for (const { item, replies, turnId } of records) {
      if (replies) history.set(item, { turnId, ...questionReplyContent(replies, sources) })
    }
  }
  return history
}
