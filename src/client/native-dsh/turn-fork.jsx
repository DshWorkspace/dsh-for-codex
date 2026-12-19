import { adaptSlot } from './slot-adapter.js'

const chatNode = 'conversation.chat.node'
const tailContent = 'conversation.chat.turnTail'

/** 在原生 DSH 分支按钮中采用 Codex 的整轮分支边界。 */
export function installTurnFork(ctx) {
  ctx.inject(['sessions'], scope => {
    adaptSlot(scope, chatNode, entry => entry.options.key === 'turn-tail', (inject, Native) => {
      const injectBoundary = (sessionId, ...args) => ({
        ...inject?.(sessionId, ...args), acp: Boolean(scope.sessions.binding(sessionId)?.session.rewindHistory),
        turnAtEnd: scope.sessions.binding(sessionId)?.session.turnAtEnd,
      })
      function TurnTail({ turnAtEnd, acp, node, renderSlot, ...props }) {
        const { data } = node
        const { closing, seq } = data
        if (!closing?.finalNode || !turnAtEnd?.(seq)) {
          // 仅支持整条分支的 Agent 仍有侧栏菜单，不能让回复按钮意外分支到末尾。
          const access = acp ? action => {
            const allowed = props.useAccess(action)
            return action !== 'session/fork' && allowed
          } : props.useAccess
          return <Native {...props} useAccess={access} node={node} renderSlot={renderSlot} />
        }

        // DSH 会比较最后的回复与它之后的记录。Codex 按整轮分支，包括回复之后的记录。
        const forkView = { ...node, data: { ...data, branchUnavailable: false,
          closing: { ...closing, finalNode: { ...closing.finalNode, seq } },
        } }
        function renderTailSlot(name, owner, ...args) {
          // 其他轮次尾部插件仍收到真实的回复位置。
          return renderSlot(name, name === tailContent ? { ...owner, seq: closing.finalNode.seq } : owner, ...args)
        }
        return <Native {...props} node={forkView} renderSlot={renderTailSlot} />
      }
      return { inject: injectBoundary, component: TurnTail }
    }, { optionalInject: true })
  })
}
