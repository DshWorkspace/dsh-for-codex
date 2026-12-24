import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { contextTimeline } from '../native-chat/context-timeline.js'
import { combineSnapshots } from './combine-snapshots.js'

// dsh-context 无论选用标签页还是侧栏都注册此入口。只对装有插件的会话订阅逐次分类。
export const contextOverlay = 'conversation.input.overlay'

export function hasContextViewer(slots) {
  return slots?.entries?.(contextOverlay).some(entry => entry.options.id === 'context-modal') ?? false
}

/** 调用和正文从两个通道到达。仅订阅视图时合并，流式文字预览不改变已确认的上下文。 */
export function createContextTimeline(events, modelCalls, headers) {
  const facts = createSnapshotStore({ turns: new Map() })
  let previous
  let revision
  const projection = combineSnapshots([events, facts], ([window, data], last) => {
    const adjacent = window.revision === revision + 1
    revision = window.revision
    if (previous === data && adjacent && window.change.kind === 'append'
      && window.change.entries.every(entry => entry.type === 'transient')) return last
    previous = data
    return contextTimeline(window.entries, data.turns, modelCalls.getSnapshot(), headers.getSnapshot(), data.current)
  })
  return {
    projection,
    update(frame) {
      let { turns, current } = facts.getSnapshot()
      if (!frame.turnContexts && !('contextComposition' in frame) && !(turns.size && frame.turnModelCalls)) return
      if (frame.turnContexts) {
        turns = new Map(turns)
        for (const [id, info] of Object.entries(frame.turnContexts)) {
          if (info) turns.set(id, info)
          else turns.delete(id)
        }
        // 文件重写可保留原来的 ID，并改变轮次顺序。
        turns = new Map([...turns].sort(([, a], [, b]) => a.turn - b.turn))
      }
      // 回退换文件时 null 表示清空，缺字段的增量才沿用上次分类。
      if ('contextComposition' in frame) current = frame.contextComposition ?? undefined
      facts.set({ turns, current })
    },
    reset() {
      facts.set({ turns: new Map() })
    },
  }
}
