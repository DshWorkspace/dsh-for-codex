import { toolText } from './tool-cards.js'

/**
 * 将已解析的内容写成 DSH 会话事件。来源决定何时换步、结算和重放，
 * 这里只维护当前步号。Codex 从检查点续写时不能再发一次轮首和步首。
 */
export function createTurnEmitter(emit, turn, step = 0) {
  const coordinates = () => ({ turn, step })
  return {
    get step() { return step },
    coordinates,
    start(time, id) {
      emit('turn/start', time, { turn, codexTurnId: id })
    },
    nextStep(time, previousEnd = time) {
      if (step) emit('step/end', previousEnd, coordinates())
      step++
      emit('step/start', time, coordinates())
    },
    end(time, reason, extra, stepEnd = time) {
      if (step) emit('step/end', stepEnd, coordinates())
      emit('turn/end', time, { turn, reason, ...extra })
    },
    user(time, message, target) {
      // DSH 根据入队与领取记录区分启动轮次的通知和运行中的插话。
      if (target) {
        emit('agent/inbox/spliced', time, { target, start: 0, inserted: [message] })
        emit('agent/inbox/spliced', time, { target, start: 0, removedCount: 1, inserted: [] })
      }
      emit('user/message', time, message, 'append')
    },
    assistant(time, id, content, source, extra) {
      emit('assistant/message', time, {
        ...coordinates(), message: { id, role: 'assistant', content, source }, stream: [], ...extra,
      }, 'append')
    },
    compact(time, compactionId, started, error) {
      emit(started ? 'compaction/start' : 'compaction/end', time, { ...coordinates(), compactionId, ...(error && { error }) })
    },
    // 结果消息与调用可以有不同的原生 ID。是否已收到回执与是否有正文、计时无关。
    tool(time, callId, card, result, extra) {
      const { name, args, output, meta, isError } = card
      emit('tool/call', time, { ...coordinates(), callId, name, arguments: JSON.stringify(args), ...extra })
      if (!result) return
      const { id, time: end, ...timing } = result
      emit('tool/result', end, {
        ...coordinates(), ...timing, ...(meta && { meta }),
        message: { id, role: 'tool', content: [{ type: 'text', text: toolText(output) }],
          source: { kind: 'tool', callId }, toolCallId: callId, isError: Boolean(isError) },
      }, 'append')
    },
  }
}
