import { readPage } from '../api.js'
import { sessionReadScope } from './catalog.js'
import { codexNativeSessionId } from './codex-session-id.js'
import { replaceMethod } from './replace-method.js'

function skillHit(draft, caret, draftRev) {
  const match = /(?<![\p{L}\p{M}\p{N}_$\\])\$([\p{L}\p{M}\p{N}_:-]*)$/u.exec(draft.slice(0, caret))
  if (!match) return
  const start = match.index
  const end = caret + draft.slice(caret).match(/^[\p{L}\p{M}\p{N}_:-]*/u)[0].length
  return {
    trigger: '$', query: match[1], quoted: false, position: draft.search(/\S/) === start ? 'leading' : 'inline',
    span: { start, end, draftRev },
  }
}

/** 将 Codex 的 $ 输入交给 DSH 原生候选菜单和编辑器选取流程。 */
export function installCodexSkills(ctx, aggregate = false) {
  const native = id => aggregate ? codexNativeSessionId(id) : id
  // 聚合页的 / 菜单还会预热 DSH 原生技能目录，不能用外部显示 ID 查找原生会话。
  if (aggregate) ctx.inject(['remote.skills', 'sessions'], scope => scope.effect(() => {
    const skills = scope.get('remote.skills')
    const list = skills.list
    return replaceMethod(skills, 'list', function (request, signal) {
      if (request.sessionId && (native(request.sessionId) !== undefined || scope.sessions.acpSession(request.sessionId))) {
        return Promise.resolve({ ok: true, value: { skills: [] } })
      }
      return list.call(this, request, signal)
    })
  }))
  return installSkillSource(ctx, aggregate ? 'codex-skill' : 'skill', aggregate ? id => native(id) !== undefined : null,
    async (sessions, id, signal) => {
      const target = sessionReadScope(sessions, id, undefined, native(id))
      return target ? (await readPage('skills', target, signal)).skills : []
    }, '$')
}

/** 复用原生菜单和选区校验。选中后插入来源自己能识别的可编辑文本。 */
export function installSkillSource(ctx, name, ownsSession, load, prefix) {
  return ctx.inject(['inputTriggers', 'sessions'], scope => scope.effect(() => {
    const triggers = scope.inputTriggers
    const source = {
      trigger: '$',
      name,
      async candidates({ sessionId }, { query, signal }) {
        if (ownsSession && !ownsSession(sessionId)) return []
        const skills = await load(scope.sessions, sessionId, signal)
        const search = query.toLowerCase()
        return skills.filter(({ name, label }) => name.toLowerCase().includes(search) || label?.toLowerCase().includes(search))
      },
      onPick({ candidate, session }) {
        const marker = typeof prefix === 'function' ? prefix(scope.sessions, session.sessionId) : prefix
        return { text: `${marker}${candidate.name} ` }
      },
    }
    const unregister = triggers.registerSource(source)
    const sessionOf = triggers.sessionOf
    const controllers = new Map()
    function withSkillTrigger(actx) {
      const controller = sessionOf.call(this, actx)
      if (ownsSession && !ownsSession(scope.sessions.scopeOf(actx))) return controller
      if (controllers.has(controller)) return controller
      const track = controller.track
      let previousHit
      function trackSkills(draft, caret, guard, draftRev) {
        if (guard.tier === 'frozen') return track.call(this, draft, caret, guard, draftRev)
        const hit = skillHit(draft, caret, draftRev)
        if (!hit) {
          previousHit = undefined
          return track.call(this, draft, caret, guard, draftRev)
        }
        if (previousHit?.query === hit.query && previousHit.span.start === hit.span.start
          && previousHit.span.end === hit.span.end && previousHit.span.draftRev === draftRev) return
        previousHit = hit
        // 当前 DSH 的输入检测仅识别 / 和 @。复用控制器的原生菜单入口和选区校验。
        this.toggleSource(source.name, hit)
        this.launcher.set(null)
      }
      const restore = () => {
        if (controller.track === trackSkills) controller.track = track
        controllers.delete(controller)
      }
      controller.track = trackSkills
      controllers.set(controller, restore)
      actx.effect(() => restore)
      return controller
    }
    triggers.sessionOf = withSkillTrigger
    return () => {
      if (triggers.sessionOf === withSkillTrigger) triggers.sessionOf = sessionOf
      for (const restore of controllers.values()) restore()
      unregister()
    }
  }))
}
