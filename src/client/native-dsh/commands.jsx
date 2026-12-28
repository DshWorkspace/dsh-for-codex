import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  IconCodeOutlineRegular, IconDownloadOutlineRegular, IconEditOutlineRegular, IconFlatListOutlineRegular, IconGoalOutlineRegular,
  IconInfoOutlineRegular, IconNewChatOutlineRegular, IconPlanOutlineRegular, IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useSyncExternalStore } from 'react'
import { CommandDetails, CompactChip } from './command-details.jsx'
import { createPlanAction, PlanChip } from './plan-command.jsx'
import { GoalChip, GoalReplacement, installGoalBar } from './goal-command.jsx'
import { commandUnavailable } from './command-action.jsx'
import { installComposerModeLabel } from './composer-mode-label.jsx'
import { installSessionExport } from './session-export.jsx'
import { adaptSlot } from './slot-adapter.js'
import { replaceMethod } from './replace-method.js'

const overlay = 'conversation.input.overlay'
const modeSlot = 'conversation.input.plan'
const locale = 'codex.commands'
export const commandLabels = {
  zh: {
    new: '新建会话', 'new.description': '打开新会话，保留当前会话历史',
    clear: '新建会话', 'clear.description': '与 /new 相同，保留当前会话历史',
    status: '会话状态', 'status.description': '查看会话配置和上下文占用',
    goal: '目标', 'goal.description': '将下一条输入提交为 Codex 目标',
    compact: '压缩上下文', 'compact.description': '压缩当前会话，可在 /compact 后附上待发送的消息',
    review: '审查改动', 'review.description': '在当前会话中发起代码审查',
    plan: '计划模式', 'plan.description': '切换计划模式',
    ps: '后台终端', 'ps.description': '列出当前会话的后台终端',
    export: '导出会话', 'export.description': '将已保存的会话导出为 Markdown',
    'export.copy': '复制 Markdown', 'export.download': '下载 Markdown', 'export.copied': '已复制 Markdown。',
    'export.copyFailed': '无法写入剪贴板，可以下载 Markdown。',
    'export.downloadFailed': '无法下载会话 Markdown，请重试。',
    rename: '重命名', 'rename.description': '重命名当前会话',
    close: '关闭', loading: '正在读取…', model: '模型', effort: '推理强度', session: '会话 ID', cwd: '工作目录',
    context: '上下文占用', used: '已使用 token', budget: 'token 预算',
    noTerminals: '此会话没有后台终端。', terminalsUnavailable: '此会话的后台终端列表不可用。',
    cancel: '取消', pending: '正在提交给 Codex…', awaitingMode: '已提交，正在等待 Codex 确认模式…',
    readOnly: '此会话仅供查看。', unavailable: '会话历史未就绪。',
    busy: '此会话正在运行，请在轮次结束后重试。', blank: '此会话还没有可压缩的历史。',
    'compact.detail': 'Codex 将压缩当前会话的上下文。进度和结果会显示在聊天中。',
    'compact.run': '压缩', 'compact.run.unarchive': '取消归档并压缩',
    'compact.input': '压缩后发送（选填）', 'compact.send': '压缩后发送', 'compact.send.unarchive': '取消归档并压缩后发送',
    'compact.busy': '填写后续消息，可在当前轮次正常结束后压缩并发送。',
    'compact.waiting': '等待压缩', 'compact.starting': '正在启动压缩', 'compact.compacting': '压缩后待发送',
    'compact.sending': '正在发送后续消息', 'compact.failed': '压缩后发送已暂停', 'compact.uncertain': '待核对发送结果',
    'compact.cancel': '取消后续发送', 'compact.retry': '重试', 'compact.check': '核对回执',
    'compact.retry.unarchive': '取消归档并重试',
    'compact.dismiss': '移除记录', 'compact.images': '图片 × {count}',
    'review.detail': '选择审查范围。结果会显示在当前聊天中。',
    'review.target': '审查范围', 'review.uncommittedChanges': '未提交的改动', 'review.baseBranch': '相对指定分支的改动',
    'review.commit': '指定提交', 'review.custom': '自定义审查', 'review.branch': '分支名', 'review.sha': '提交 ID',
    'review.instructions': '审查要求', 'review.run': '开始审查', 'review.run.unarchive': '取消归档并审查',
    'plan.exit': '退出计划模式', 'plan.enter.unarchive': '取消归档并进入计划模式', 'plan.exit.unarchive': '取消归档并退出计划模式',
    'plan.changeFailed': '模式切换失败',
    'goal.exit': '退出目标输入模式', 'goal-budget': '设置目标预算', 'goal-budget.description': '设置此次目标的 token 预算',
    'goal.optionalBudget': 'token 预算（选填）', 'goal.saveBudget': '保存', 'goal.invalidBudget': '请输入正整数。',
    'goal.replace': '替换目标', 'goal.confirmReplace': '将以输入栏正文替换当前目标。',
    'goal.resumeBudget': '目标的 token 预算已用完。可通过 /goal 设置新的预算。',
    'goal.resumeBlocked': 'Codex 未能继续目标，请查看当前状态。',
    'goal.completed': '已在 {seconds}s 内达成目标',
  },
  en: {
    new: 'New session', 'new.description': 'Start a new session and keep the current history',
    clear: 'New session', 'clear.description': 'Alias for /new. Keeps the current history.',
    status: 'Session status', 'status.description': 'View session configuration and context usage',
    goal: 'Goal', 'goal.description': 'Submit the next input as a Codex goal',
    compact: 'Compact context', 'compact.description': 'Compact context or use /compact message to send a follow-up',
    review: 'Review changes', 'review.description': 'Start a code review in the current session',
    plan: 'Plan mode', 'plan.description': 'Toggle Plan mode',
    ps: 'Background terminals', 'ps.description': 'List background terminals for the current session',
    export: 'Export session', 'export.description': 'Export the saved conversation as Markdown',
    'export.copy': 'Copy Markdown', 'export.download': 'Download Markdown', 'export.copied': 'Markdown copied.',
    'export.copyFailed': 'Could not write to the clipboard. Download the Markdown instead.',
    'export.downloadFailed': 'Could not download the session Markdown. Try again.',
    rename: 'Rename', 'rename.description': 'Rename the current session',
    close: 'Close', loading: 'Loading…', model: 'Model', effort: 'Reasoning effort', session: 'Session ID', cwd: 'Working directory',
    context: 'Context usage', used: 'Tokens used', budget: 'Token budget',
    noTerminals: 'This session has no background terminals.', terminalsUnavailable: 'The background terminal list is unavailable for this session.',
    cancel: 'Cancel', pending: 'Submitting to Codex…', awaitingMode: 'Submitted. Waiting for Codex to confirm the mode…',
    readOnly: 'This session is read-only.', unavailable: 'Session history is unavailable.',
    busy: 'This session is running. Try again after the turn ends.', blank: 'This session has no history to compact.',
    'compact.detail': 'Codex will compact the context for this session. Progress and results appear in the chat.',
    'compact.run': 'Compact', 'compact.run.unarchive': 'Unarchive and compact',
    'compact.input': 'Send after compaction (optional)', 'compact.send': 'Compact and send', 'compact.send.unarchive': 'Unarchive, compact and send',
    'compact.busy': 'Enter a follow-up to compact and send after this turn completes successfully.',
    'compact.waiting': 'Waiting to compact', 'compact.starting': 'Starting compaction', 'compact.compacting': 'Follow-up pending',
    'compact.sending': 'Sending follow-up', 'compact.failed': 'Follow-up paused', 'compact.uncertain': 'Check follow-up delivery',
    'compact.cancel': 'Cancel follow-up', 'compact.retry': 'Retry', 'compact.check': 'Check receipt',
    'compact.retry.unarchive': 'Unarchive and retry',
    'compact.dismiss': 'Dismiss record', 'compact.images': 'Images × {count}',
    'review.detail': 'Choose what to review. The results appear in this chat.',
    'review.target': 'Review target', 'review.uncommittedChanges': 'Uncommitted changes', 'review.baseBranch': 'Changes against a base branch',
    'review.commit': 'Specific commit', 'review.custom': 'Custom review', 'review.branch': 'Branch name', 'review.sha': 'Commit ID',
    'review.instructions': 'Review instructions', 'review.run': 'Start review', 'review.run.unarchive': 'Unarchive and review',
    'plan.exit': 'Exit Plan mode', 'plan.enter.unarchive': 'Unarchive and enter Plan mode', 'plan.exit.unarchive': 'Unarchive and exit Plan mode',
    'plan.changeFailed': 'Could not change mode',
    'goal.exit': 'Exit Goal input mode', 'goal-budget': 'Set goal budget', 'goal-budget.description': 'Set the token budget for this goal',
    'goal.optionalBudget': 'Token budget (optional)', 'goal.saveBudget': 'Save', 'goal.invalidBudget': 'Enter a positive whole number.',
    'goal.replace': 'Replace goal', 'goal.confirmReplace': 'The text in the composer will replace the current goal.',
    'goal.resumeBudget': 'The goal is out of tokens. Use /goal to set a new budget.',
    'goal.resumeBlocked': 'Codex could not resume this goal. Check its current status.',
    'goal.completed': 'Goal achieved in {seconds}s',
  },
}

function CommandOverlay({ controls, ...props }) {
  return controls && <>
    <CommandDialog {...props} {...controls} />
    <GoalReplacement {...props} session={controls.session} />
  </>
}

function ComposerModes(props) {
  return props.controls && <><GoalChip {...props} /><PlanChip {...props} /><CompactChip {...props} /></>
}

function CommandDialog({ commandRequest, session, threadId, ...props }) {
  const request = useSyncExternalStore(commandRequest.subscribe, commandRequest.getSnapshot)
  useEffect(() => () => commandRequest.set(null), [commandRequest])
  if (!request) return null
  const onClose = () => {
    if (commandRequest.getSnapshot() === request) commandRequest.set(null)
  }
  return <CommandDetails {...props} {...request} session={session} sessionId={session.sessionId} threadId={threadId}
    key={`${session.sessionId}:${request.command}`} onClose={onClose} />
}

/** 和右键菜单使用同一动作及弹窗，沿用所属来源的改名权限检查。 */
export async function openRenameMenu(scope, sessionId) {
  const summary = scope.sessions.list.getSnapshot().byId[sessionId]
  const menu = scope.contextMenus.resolve({ kind: 'session', value: { sessionId, displayTitle: summary?.displayTitle ?? '' } })
  try {
    const findRename = () => menu.source.getSnapshot().find(item => item.commandId === 'session.rename')
    let action = findRename()
    if (!action) {
      await menu.ready
      action = findRename()
    }
    if (action) menu.select(action.id)
  } finally {
    menu.dispose()
  }
}

/** 给 DSH 原生命令菜单贡献 Codex 命令，按触发命令时的会话 ID 执行。 */
export function installCommands(ctx, nativeThreadId = id => id, draftPicker) {
  const aggregate = Boolean(draftPicker)
  ctx.effect(() => ctx.locale.register(locale, commandLabels))
  const t = ctx.locale.bind(locale)
  installGoalBar(ctx, t, nativeThreadId)
  installComposerModeLabel(ctx)
  installSessionExport(ctx, t, nativeThreadId)

  ctx.inject(['commandUi', 'sessions', 'conversation', 'contextMenus', 'remoteAccess', 'uiWorkspace'], scope => {
    const { commandUi, sessions } = scope
    const controls = new WeakMap()
    function controlsFor(sessionId) {
      const threadId = nativeThreadId(sessionId)
      if (threadId === undefined) return undefined
      const binding = sessions.binding(sessionId)
      if (!binding) return
      if (!controls.has(binding)) {
        const { session } = binding
        const focus = () => {
          if (sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView) scope.conversation.input.for(binding.ctx).focus()
        }
        controls.set(binding, { session, threadId, focus, commandRequest: createSnapshotStore(null), planAction: createPlanAction(binding.ctx, session) })
      }
      return controls.get(binding)
    }
    const available = ({ sessionId }) => nativeThreadId(sessionId) !== undefined && Boolean(sessions.binding(sessionId))
    const modeAvailable = context => {
      if (!available(context)) return false
      const { sessionId } = context
      const state = sessions.binding(sessionId)?.session.getSnapshot()
      return Boolean(state && !commandUnavailable(state))
    }
    const newSession = {
      icon: IconNewChatOutlineRegular, access: 'session/create',
      run({ sessionId }) {
        // 聚合工作区可能已有其他来源的草稿，和侧栏一样在原生导航选择草稿前指定来源。
        if (draftPicker) draftPicker.start(scope.uiWorkspace, draftPicker.sourceForSession(sessionId).id)
        else scope.uiWorkspace.startSession()
      },
    }
    const commands = [
      { name: 'new', ...newSession },
      { name: 'clear', ...newSession },
      { name: 'status', icon: IconInfoOutlineRegular },
      { name: 'goal', icon: IconGoalOutlineRegular, available: modeAvailable, async run({ sessionId }) {
        const { session, planAction, focus } = controlsFor(sessionId)
        const { planMode, archived } = session.getSnapshot()
        const change = planAction.getSnapshot()
        if (change?.pending) return
        if (change?.archivedMode) planAction.dismiss()
        if ((planMode === 'plan' || change?.mode === 'plan') && !archived && !await planAction.select('default', false)) return
        if (!session.goalDraft.getSnapshot()) session.goalDraft.set({ budget: '' })
        focus()
      } },
      { name: 'goal-budget', icon: IconGoalOutlineRegular, available: context => {
        if (!modeAvailable(context)) return false
        const { session } = sessions.binding(context.sessionId)
        return Boolean(session.goalDraft.getSnapshot() && !session.getSnapshot().planChanging)
      } },
      { name: 'compact', icon: IconFlatListOutlineRegular },
      { name: 'review', icon: IconSearchOutlineRegular },
      { name: 'plan', icon: IconPlanOutlineRegular, available: modeAvailable, run({ sessionId }) {
        const { session, planAction, focus } = controlsFor(sessionId)
        const draft = session.goalDraft.getSnapshot()
        if (session.getSnapshot().planMode === 'plan' && draft) session.goalDraft.clear(draft)
        else planAction.request(session.getSnapshot().planMode === 'plan' ? 'default' : 'plan')
        focus()
      } },
      { name: 'ps', icon: IconCodeOutlineRegular },
      { name: 'export', icon: IconDownloadOutlineRegular },
      {
        name: 'rename', icon: IconEditOutlineRegular,
        available: session => available(session)
          && scope.remoteAccess.source('session', session.sessionId, 'session/rename').getSnapshot(),
        run: ({ sessionId }) => openRenameMenu(scope, sessionId),
      },
    ]
    scope.effect(() => {
      const directory = commandUi.directory
      const fetchCommands = directory.fetchCommands
      return replaceMethod(directory, 'fetchCommands', function (sessionId) {
        // Codex 命令由本插件提供，原生会话继续读取各自的 DSH Agent 目录。
        return nativeThreadId(sessionId) === undefined ? fetchCommands.call(this, sessionId) : Promise.resolve([])
      })
    })
    if (aggregate) scope.effect(() => {
      const claim = commandUi.claimOf
      const contributed = new Set(commands.map(({ name }) => name))
      return replaceMethod(commandUi, 'claimOf', function (session, token) {
        const name = token.startsWith('/') ? token.slice(1) : undefined
        if (nativeThreadId(session.sessionId) !== undefined || !contributed.has(name)) return claim.call(this, session, token)
        // DSH 的空格领取和草稿恢复只检查贡献是否存在。原生会话仍应使用 Host 的参数领取逻辑。
        const descriptor = this.directory.resolve(session.sessionId, name)
        return descriptor?.input === undefined ? undefined : this.leadingClaim(descriptor, session, name)
      })
    })
    for (const { name, icon, access, available: canRun = available, run = ({ sessionId }) => controlsFor(sessionId)?.commandRequest.set({ command: name }) } of commands) {
      const register = () => commandUi.register({
        name, icon, label: () => t(name), description: () => t(`${name}.description`), available: canRun,
        ui: { kind: 'action', run },
      })
      if (access) scope.remoteAccess.whenAccess(access, register)
      else scope.effect(register)
    }
    scope.slots.inject(overlay, () => scope.slots.register({
      name: overlay, id: 'codex-command-details', order: 30, locale,
      inject: sessionId => ({ controls: controlsFor(sessionId) }),
    }, CommandOverlay))
    if (aggregate) adaptSlot(scope, modeSlot, entry => entry.locale === 'plan', (inject, Native) => ({
      inject(sessionId, ...args) {
        if (nativeThreadId(sessionId) === undefined) return inject(sessionId, ...args) ?? {}
        return { codexPlan: true, controls: controlsFor(sessionId) }
      },
      component({ codexPlan, ...props }) {
        return codexPlan ? <ComposerModes {...props} t={t} /> : <Native {...props} />
      },
    }))
    scope.slots.inject(modeSlot, () => scope.slots.register({
      name: modeSlot, locale, ...(aggregate && { priority: -1 }),
      inject: sessionId => ({ controls: controlsFor(sessionId) }),
    }, ComposerModes))
  })
}
