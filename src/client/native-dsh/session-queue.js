import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { readInlineUserImages } from '../native-chat/attachments.js'
import { projectUserContent } from '../native-chat/events.js'
import { userInputText } from '../../shared/user-input.js'

/** 原生待发项和插话副本共用图片缓存。队列更新在会话的串行投影内发布，再核对异步问题。 */
export function createSessionQueue(threadId, signal, enqueue, publishQuestions) {
  let queueImages = new Map()
  const queueStore = createSnapshotStore([])
  const inbox = createSnapshotStore({ 'next-turn': [], 'next-step': [] })

  async function publishQueue(submissions, lifetime, steers = []) {
    const images = await Promise.all([...submissions, ...steers.map(({ item }) => item)]
      .map(({ id, input }) => readInlineUserImages(`queue:${id}`, input, lifetime, queueImages)))
    lifetime.throwIfAborted()
    // 待发缩略图只跟随当前队列，正文的原生图片缓存由历史引用持有。
    queueImages = new Map(images.flat().filter(Boolean))
    const projectQueuedContent = ({ id, input }) =>
      projectUserContent(`queue:${id}`, input, queueImages, { threadId, queuedSubmissionId: id })
    const queuedSteers = steers.map(({ item, status }) => {
      const content = projectQueuedContent(item)
      const attachments = content.flatMap(part => {
        if (part.type === 'image') return [{ type: 'image', value: { previewUrl: queueImages.get(part.attachment.attachmentId).url } }]
        if (part.type === 'file') return [{ type: 'file', value: part.attachment }]
        return []
      })
      return { item, status, requestId: item.id, placement: 'queued', text: userInputText(content), attachments }
    })
    inbox.set({ 'next-turn': submissions.map(item => ({ id: item.id, role: 'user',
      source: { kind: 'user', rpcId: item.clientUserMessageId }, content: projectQueuedContent(item),
    })), 'next-step': [], ...(queuedSteers.length && { queuedSteers }) })
    queueStore.set(submissions)
    publishQuestions()
  }

  /** 主动核对插话时，保留在请求期间到达的较新队列推送。 */
  function captureQueueView() {
    const queueBefore = queueStore.getSnapshot()
    return (submissions, steers) => enqueue(async () => {
      if (queueStore.getSnapshot() === queueBefore) await publishQueue(submissions, signal, steers)
    })
  }

  return { queueStore, inbox, publishQueue, captureQueueView, queuedImageUrl: id => queueImages.get(id)?.url }
}
