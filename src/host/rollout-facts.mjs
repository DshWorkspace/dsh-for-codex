import { isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { isDeepStrictEqual } from 'node:util'
import { permissionOf } from '../shared/permissions.js'
import { planModeOf } from '../shared/plan-mode.js'
import { goalCommandObjective } from '../shared/user-input.js'
import { goalCompletion } from '../shared/goal-completion.js'
import { historyProjectionId } from '../shared/history-projection.js'
import { findThreadRollouts, openRollout } from './rollout-file.mjs'
import { recordResponseUsage, recordTokenUsage, recordTurnTiming } from './rollout-usage.mjs'
import { completeModelExecution, recordCompaction, recordContextSize, recordModelOutput, recordModelUsage,
  recordOutputMeasurement } from './rollout-model-calls.mjs'
import { recordCompletedTool, updateExecutions } from './rollout-efficiency.mjs'
import { contextBreakdown, contextComposition, matchUserMessage, recordContextItem, retainedMessages } from './rollout-context.mjs'
import { indexGeneratedImage, indexImageViews, recordImageView } from './rollout-images.mjs'
import { recordAgentMessage } from './rollout-agents.mjs'
import { createWeeklyReader, weeklyRecords } from './weekly-usage.mjs'

const statuses = new Set(['pending', 'in_progress', 'completed'])
const userCancelled = /^(?:aborted by user(?: after \d[\d.msµnh ]*)?\.?|Wall time: \d+(?:\.\d+)? seconds\r?\naborted by user)\s*$/i

function normalizePlan(value) {
  if (!Array.isArray(value?.plan) || !value.plan.every(step => typeof step?.step === 'string' && statuses.has(step.status))) return
  return value.plan.map(({ step, status }) => ({ content: step, status }))
}

function readGoalToolResult(output, threadId, recordedGoal) {
  const parts = Array.isArray(output) ? output.map(part => part.text) : [output]
  for (const part of parts) {
    if (typeof part !== 'string' || !part.includes('"goal"')) continue
    let value
    try { value = JSON.parse(part) } catch { continue }
    const goal = value?.goal
    if (!goal || goal.threadId !== threadId || (recordedGoal &&
      (goal.objective !== recordedGoal.objective || goal.createdAt !== recordedGoal.createdAt))) continue
    return goal
  }
}

function displayPermission(recorded, turn) {
  const permission = recorded?.permission
  const sandbox = turn?.permission.sandbox
  // 设置检查点保存完整规则，轮次还保存 Codex 给这些规则的沙箱名称。
  if (permission?.sandbox === 'managed' && sandbox && sandbox !== 'managed'
    && recorded.cwd && recorded.cwd === turn.cwd && recorded.profile && isDeepStrictEqual(recorded.profile, turn.profile)) {
    return { ...permission, sandbox }
  }
  return permission
}

/** 仅消费 Codex 原生 rollout 中已落盘的结构化事实。后续读取从上次字节位置继续。 */
export function createRolloutFacts(path, signal, threadId, images, contextTimeline = false, readRates, usageOnly = false) {
  if (!path || !isAbsolute(path)) return undefined
  const pendingPlans = new Map()
  const pendingToolCalls = new Map()
  const pendingTurns = new Map()
  const turnDirectories = new Map()
  const turnEnvironments = new Map()
  const turnStats = new Map()
  const turnModelCalls = new Map()
  const turnContexts = new Map()
  const turnImageViews = new Map()
  const turnAgentMessages = new Map()
  const plans = new Map()
  let weeklyReader
  let forkedFromId
  let rebuildTurns = false
  let turns = []
  let cursor
  let identity
  let generation = 0
  let settingsChanges = 0
  let ownedPermission
  let legacyPermission
  let savedPlanMode
  let savedServiceTier
  let followsOwner = false
  let permissionSequence = 0
  let recordedGoal
  let pendingGoalInput
  const previous = {}
  const pending = new Set()
  let queue = Promise.resolve()

  function forgetImages(removed) {
    if (!images) return
    for (const turn of removed) {
      if (turn.imageViews) for (const key of Object.values(turn.imageViews)) images.delete(key)
    }
  }
  if (images) signal.addEventListener('abort', () => forgetImages(turns), { once: true })

  function currentTurn() {
    if (!turns.length) turns.push({ context: {} })
    return turns.at(-1)
  }

  function startTimeline(turn) {
    if (!contextTimeline || !turn.id || turn.timeline) return
    // 旧记录可能在首轮之前单独保存基础指令，不为它分配用户轮次。
    turn.timeline = { turn: turns.length - (turns[0].id ? 0 : 1) }
    pendingTurns.set(turn.id, turn)
  }

  function recordPermission(settings) {
    const permission = permissionOf(settings, 'saved')
    if (permission) return { sequence: ++permissionSequence, permission, cwd: settings.cwd, profile: settings.permission_profile }
  }

  // 轮次详情只接受本轮的启动和配置记录。工作目录已有独立增量，权限只传显示名和策略。
  function recordEnvironment(turn, fields) {
    if (!turn?.id) return
    const changes = Object.entries(fields).filter(([key, value]) =>
      typeof value === 'string' && value && turn.environment?.[key] !== value)
    if (!changes.length) return
    turn.environment = { ...turn.environment, ...Object.fromEntries(changes) }
    pendingTurns.set(turn.id, turn)
  }

  // 将套餐和模型系列映射到本会话内的系数下标。后台校准完成后只补发系数，不重发调用历史。
  function attachWeight(row, turn, fallback) {
    const source = fallback ?? row
    if (!turn || !source.plan || !(row.weight > 0)) return
    const key = JSON.stringify([source.account, source.plan])
    const index = plans.get(key)?.index ?? plans.size * 2
    plans.set(key, { index, row: source })
    const call = turn.modelCalls.at(-1)
    function update(weekly) {
      if (weekly) call.weekly = weekly
      else delete call.weekly
      turn.callsFrom = Math.min(turn.callsFrom ?? Infinity, call.index)
      pendingTurns.set(turn.id, turn)
    }
    const slot = index + row.family
    // 套餐和权重与暂估一致时，只更新校准用的快照，不重发调用。
    if (!call.weekly || call.weekly[0] !== slot || call.weekly[1] !== row.weight) update([slot, row.weight])
    // 后续调用可能仍在本轮，撤回时必须指向原响应，且不能恢复已回退的轮次。
    if (fallback) return () => { if (turns.includes(turn)) update() }
  }

  function parseRecord(text) {
    if (usageOnly) {
      if (!weeklyRecords.test(text.slice(0, 220))) return
    } else if (!/"(?:session_meta|task_started|turn_started|task_complete|turn_complete|turn_aborted|thread_rolled_back|thread_goal_(?:updated|cleared)|item_completed|user_message|plan_update|token_count|token_usage_record|thread_settings_applied|turn_context|response_item|compacted|context_compacted)"/.test(text)) return
    try { return JSON.parse(text) } catch { return }
  }

  function consume(record, location) {
    const value = record.payload
    if (record.type === 'token_usage_record') {
      const turn = turns.findLast(turn => turn.id === value?.turn_id)
      // 继承记录后的 token_count 也属于祖先，不能再按旧格式累计快照补算一次。
      if (usageOnly && value?.thread_id && value.thread_id !== threadId) {
        if (turn) turn.inherited = true
        return
      }
      if (recordModelUsage(turn, value, record.timestamp, usageOnly)) {
        turn.rootTurnId ??= value.root_turn_id
        if (usageOnly) {
          const call = turn.modelCalls.at(-1)
          call.rootTurnId = value.root_turn_id ?? turn.rootTurnId
          call.responseId = value.response_id
        }
        weeklyReader?.(record, turn)
        const firstInFork = Boolean(forkedFromId) && turn.modelCalls.length === 1 && turns.find(row => row.id) === turn
          && (!value.thread_id || value.thread_id === threadId)
        recordResponseUsage(turn, value, firstInFork)
        pending.add('tokenUsage')
        pendingTurns.set(turn.id, turn)
      }
      return
    }
    weeklyReader?.(record)
    // 档位、压缩等信息已交给同一套估算器。子会话不需要构建消息、上下文或工具投影。
    if (usageOnly && record.type !== 'session_meta' && record.type !== 'turn_context'
      && (record.type !== 'event_msg' || !['task_started', 'turn_started', 'thread_rolled_back', 'token_count'].includes(value?.type))) return
    if (record.type === 'session_meta') {
      // 继承的元数据不能把直接来源改成更早的祖先。
      if (!value?.id || value.id === threadId) {
        const id = value?.forked_from_id
        forkedFromId = typeof id === 'string' && id && id !== threadId ? id : undefined
        pending.add('forkedFromId')
      }
      return
    }
    if (record.type === 'compacted') {
      // 压缩替换整个窗口。缺少替换历史时也必须丢弃旧窗口的估算。
      const turn = currentTurn()
      const before = turns.findLast(row => row.contextTokens !== undefined)?.contextTokens
      if (recordCompaction(turn, value?.compaction_response_id, before)) pendingTurns.set(turn.id, turn)
      turn.pendingResponse = undefined
      turn.lastModelInput = undefined
      turn.context = {}
      const history = Array.isArray(value?.replacement_history) ? value.replacement_history : []
      for (const item of history) recordContextItem(turn.context, item)
      if (turn.timeline) {
        const retained = retainedMessages(turns, history)
        const time = Date.parse(record.timestamp)
        const event = { after: turn.modelCalls?.length ?? 0, retained, ...(Number.isFinite(time) && { time }) }
        turn.timeline = { ...turn.timeline, compactions: [...(turn.timeline.compactions ?? []), event] }
        pendingTurns.set(turn.id, turn)
        pending.add('contextComposition')
      }
      pending.add('contextBreakdown')
      return
    }
    if (record.type === 'turn_context') {
      const turn = currentTurn()
      const turnId = value?.turn_id ?? turn.id
      // 上下文可能晚于下一轮的开始记录到达。按原生 ID 找回它所属的轮次。
      const owner = turn.id && turnId !== turn.id ? turns.findLast(candidate => candidate.id === turnId) : turn
      const permission = recordPermission(value)
      if (permission && owner) {
        owner.permission = { ...permission, turnId }
        pending.add('permission').add('turnPermission')
      }
      if (owner && !owner.id && turnId) {
        owner.id = turnId
        startTimeline(owner)
      }
      if (owner && typeof value?.cwd === 'string' && isAbsolute(value.cwd)) {
        owner.cwd = value.cwd
        if (owner.id) pendingTurns.set(owner.id, owner)
      }
      const mode = planModeOf(value)
      const { sandbox, profileId, approvalPolicy, approvalsReviewer } = permission?.permission ?? {}
      recordEnvironment(owner, { model: value?.model, effort: value?.effort, mode, sandbox, profileId,
        approvalPolicy, approvalsReviewer })
      if (mode) {
        if (owner) owner.planMode = mode
        pending.add('planMode')
      }
      return
    }
    if (record.type === 'event_msg') {
      if (value?.type === 'item_completed') {
        const owner = value.turn_id ? turns.findLast(turn => turn.id === value.turn_id) : turns.at(-1)
        if (recordOutputMeasurement(owner, value)) pendingTurns.set(owner.id, owner)
        if (recordCompletedTool(owner, value)) pendingTurns.set(owner.id, owner)
        if (images && indexGeneratedImage(images, owner, value, location)) {
          pendingTurns.set(owner.id, owner)
        }
      }
      if (value?.type === 'task_started' || value?.type === 'turn_started') {
        if (!value.turn_id || turns.at(-1)?.id !== value.turn_id) {
          // 每轮只继承分类计数。回退删除后续轮次即可恢复当时的活跃窗口。
          turns.push({ id: value.turn_id, rootTurnId: value.root_turn_id, context: { ...turns.at(-1)?.context } })
          startTimeline(currentTurn())
          pending.add('turnPermission')
        }
        const { turn_trigger: trigger, initiating_agent_path: agentPath } = value.turn_attribution ?? {}
        recordEnvironment(currentTurn(), { trigger, agentPath, mode: value.collaboration_mode_kind })
        if (value.turn_id && trigger === 'goal' && pendingGoalInput) {
          currentTurn().goalInput = pendingGoalInput
          pendingGoalInput = undefined
          pending.add('goalInputs')
        }
        pendingPlans.clear()
        pendingToolCalls.clear()
      } else if (value?.type === 'task_complete' || value?.type === 'turn_complete' || value?.type === 'turn_aborted') {
        const turn = value.turn_id ? turns.findLast(turn => turn.id === value.turn_id) : turns.at(-1)
        if (turn?.id) {
          turn.pendingCompaction = undefined
          recordTurnTiming(turn, value)
          pendingTurns.set(turn.id, turn)
        }
      } else if (value?.type === 'thread_rolled_back' && Number.isSafeInteger(value.num_turns) && value.num_turns > 0) {
        forgetImages(turns.splice(Math.max(0, turns.length - value.num_turns)))
        // 客户端最后一轮移除时释放统计，下一次调用需要重新下发系数。
        if (!turns.some(turn => turn.modelCalls)) plans.clear()
        pendingPlans.clear()
        pendingToolCalls.clear()
        pendingGoalInput = undefined
        invalidateProjection()
      } else if (value?.type === 'thread_goal_updated' && value.threadId === threadId) {
        const goal = value.goal
        const objective = goal?.objective?.trim()
        if (goal?.status === 'active' && objective && (goal.createdAt !== recordedGoal?.createdAt || objective !== recordedGoal?.objective)) {
          // Codex 的自动目标轮次没有 UserMessage。只用目标写入和轮次归因恢复输入，用量更新不会生成气泡。
          const time = Date.parse(record.timestamp)
          pendingGoalInput = { objective, ...(Number.isFinite(time) && { time }) }
        }
        recordedGoal = objective && { objective, createdAt: goal.createdAt }
      } else if (value?.type === 'thread_goal_cleared' && value.threadId === threadId) {
        recordedGoal = pendingGoalInput = undefined
      } else if (images && value?.type === 'item_completed' && value.item?.type === 'ImageView') {
        if (value.turn_id === currentTurn().id) recordImageView(pendingToolCalls, value.item.id)
      } else if (value?.type === 'item_completed' && value.item?.type === 'UserMessage') {
        const turn = turns.findLast(turn => turn.id === value.turn_id)
        if (!turn || !value.item.id) return
        if (turn.timeline) matchUserMessage(turn, value.item)
        const objective = goalCommandObjective(value.item.content)
        if (!objective) return
        const input = { objective, messageId: value.item.id }
        turn.goalMessage = input
        // 记录桌面端气泡的身份，使同一条消息既能高亮，也不会在自动续跑时重复出现。
        if (objective === pendingGoalInput?.objective) {
          turn.goalInput = { ...pendingGoalInput, ...input }
          pendingGoalInput = undefined
          pending.add('goalInputs')
        }
      } else if (value?.type === 'plan_update') {
        const plan = normalizePlan(value)
        if (plan) {
          currentTurn().todos = plan
          pending.add('todos')
        }
      } else if (value?.type === 'token_count') {
        const turn = currentTurn()
        if (turn.inherited && !turn.modelCalls) return
        if (recordTokenUsage(turn, value.info, turns.findLast(row => row.totalUsage)?.totalUsage)) {
          // 缺少逐次响应记录的旧历史仍有累计用量，不能把旧请求并入后续响应。
          if (turn.pendingResponse) turn.lastModelInput = undefined
          turn.pendingResponse = undefined
          pending.add('tokenUsage')
          if (turn.id) pendingTurns.set(turn.id, turn)
        }
        if (recordContextSize(turn, value.info?.last_token_usage)) pendingTurns.set(turn.id, turn)
        const pressureTokens = value.info?.last_token_usage?.total_tokens
        const contextWindow = value.info?.model_context_window
        if (Number.isSafeInteger(pressureTokens) && pressureTokens >= 0 && Number.isSafeInteger(contextWindow) && contextWindow > 0) {
          // Codex 使用上一轮的 total_tokens 作为活跃上下文大小，整个会话的累计用量另有字段。
          turn.contextPressure = { pressureTokens, contextWindow }
          pending.add('contextPressure')
        }
      } else if (value?.type === 'thread_settings_applied') {
        settingsChanges++
        pending.add('settingsStamp').add('planMode').add('permission')
        if (value.thread_id) followsOwner = value.thread_id === threadId
        if (followsOwner || !value.thread_id) {
          savedPlanMode = planModeOf(value.thread_settings) ?? savedPlanMode
          // 普通 thread/read 不包含速度。只接受当前线程的设置，忽略分叉前的父线程检查点。
          if (value.thread_settings?.service_tier !== undefined) {
            savedServiceTier = value.thread_settings.service_tier ?? 'default'
            pending.add('serviceTier')
          }
        }
        const permission = recordPermission(value.thread_settings)
        if (!permission) return
        // 已开始的旧轮次可以晚写上下文。同一线程的完整设置检查点才是随后权限的依据。
        if (followsOwner) ownedPermission = permission
        if (!value.thread_id) legacyPermission = permission
      }
      return
    }
    if (record.type !== 'response_item') return
    const owner = currentTurn()
    if (value.type === 'configuration_update') {
      recordEnvironment(owner, { effort: value.reasoning?.effort })
      return
    }
    if (value.type === 'agent_message' || (value.type === 'function_call' && value.namespace === 'collaboration')) {
      const turnId = value.internal_chat_message_metadata_passthrough?.turn_id
      const turn = turnId && turnId !== owner.id ? turns.findLast(candidate => candidate.id === turnId) : owner
      if (recordAgentMessage(turn, value, record.timestamp)) pendingTurns.set(turn.id, turn)
    }
    const response = recordModelOutput(owner, value, record.timestamp)
    if (contextTimeline) {
      owner.lastUserInput = value?.type === 'message' && value.role === 'user' && value.id && Array.isArray(value.content)
        ? { id: value.id, parts: value.content.filter(part => part.type === 'input_text') } : undefined
      // 一次响应可同时产生文字和多条工具调用。只在首个输出写入之前取一次快照。
      if (owner.pendingResponse) owner.pendingResponse.context ??= contextComposition(owner.context)
      pending.add('contextComposition')
    }
    recordContextItem(owner.context, value)
    pending.add('contextBreakdown')
    if (!value?.call_id) return
    const goalCall = value.type === 'function_call' && !value.namespace && ['create_goal', 'update_goal'].includes(value.name)
      ? value.name
      : value.type === 'custom_tool_call' && value.name === 'exec'
        ? value.input?.match(/\btools\.(create_goal|update_goal)\s*\(/u)?.[1] : undefined
    const input = value.type === 'custom_tool_call' && value.name === 'exec' ? value.input
      : value.type === 'function_call' && (goalCall || ['exec_command', 'shell_command', 'view_image', 'write_stdin'].includes(value.name)) ? value.arguments : undefined
    if ((typeof input === 'string' || response) && currentTurn().id) {
      pendingToolCalls.set(value.call_id, { id: value.call_id, name: value.name, input, startedAtMs: Date.parse(record.timestamp),
        response,
        ...(goalCall && { goalCall }) })
    } else if (value.type === 'custom_tool_call_output' || value.type === 'function_call_output') {
      const call = pendingToolCalls.get(value.call_id)
      pendingToolCalls.delete(value.call_id)
      if (call?.response && completeModelExecution(currentTurn(), call, Date.parse(record.timestamp), value.output)) {
        pendingTurns.set(currentTurn().id, currentTurn())
      }
      if (call?.views?.length) {
        const turn = currentTurn()
        if (indexImageViews(images, turn, call, value, location)) pendingTurns.set(turn.id, turn)
      }
      if (call?.goalCall) {
        // 桌面端可能在收到达成通知后清除目标。工具回执仍保存在原生轮次中。
        const turn = currentTurn()
        const created = call.goalCall === 'create_goal'
        const goal = readGoalToolResult(value.output, threadId, created ? undefined : recordedGoal)
        if (created && goal?.status === 'active' && turn.goalMessage && !turn.goalInput) {
          turn.goalInput = turn.goalMessage
          pending.add('goalInputs')
        }
        const completion = goalCompletion(goal)
        if (completion) {
          turn.goalCompletion = completion
          pending.add('goalCompletions')
        }
      }
      if (call && ['exec', 'exec_command', 'shell_command'].includes(call.name)
        && typeof value.output === 'string' && userCancelled.test(value.output)) {
        // 有些请求在执行前取消，Codex 只保留这对原始调用和返回，常规轮次没有工具项。
        const turn = currentTurn()
        turn.cancelledToolCalls ??= []
        const { goalCall, views, response, ...execution } = call
        turn.cancelledToolCalls.push({ ...execution, output: value.output, completedAtMs: Date.parse(record.timestamp) })
        pending.add('cancelledToolCalls')
      }
    }
    if (value.type === 'function_call' && value.name === 'update_plan' && !value.namespace) {
      try {
        const plan = normalizePlan(JSON.parse(value.arguments))
        if (plan) pendingPlans.set(value.call_id, plan)
      } catch { /* 未成功解码的调用没有可显示的计划。 */ }
    } else if (value.type === 'function_call_output') {
      const plan = pendingPlans.get(value.call_id)
      pendingPlans.delete(value.call_id)
      if (plan && value.output === 'Plan updated') {
        currentTurn().todos = plan
        pending.add('todos')
      }
    }
  }

  function collection(key, value) {
    // 只在曾有该字段时发出空集合，以清除客户端已保存的条目。
    const size = Array.isArray(value) ? value.length : Object.keys(value).length
    return size || Object.hasOwn(previous, key) ? value : undefined
  }

  const project = {
    forkedFromId: () => forkedFromId,
    weeklyRates() {
      const result = []
      for (const { row } of plans.values()) {
        const pair = readRates(row)?.get(row.plan)
        result.push(pair?.[0], pair?.[1])
      }
      if (result.some(Boolean)) return result
    },
    todos: () => turns.findLast(turn => turn.todos !== undefined)?.todos,
    tokenUsage() {
      const latest = turns.findLast(turn => turn.threadUsage || turn.totalUsage)
      return latest?.threadUsage ?? latest?.totalUsage
    },
    contextPressure: () => turns.findLast(turn => turn.contextPressure !== undefined)?.contextPressure,
    contextBreakdown: () => contextBreakdown(turns.at(-1)?.context),
    contextComposition: () => contextTimeline && turns.length ? contextComposition(turns.at(-1).context) : undefined,
    settingsStamp: () => settingsChanges ? `${generation}:${settingsChanges}` : undefined,
    permission() {
      const turn = turns.findLast(turn => turn.permission)?.permission
      const latest = (turn?.sequence ?? 0) > (legacyPermission?.sequence ?? 0) ? turn : legacyPermission
      return displayPermission(ownedPermission ?? latest, turn)
    },
    turnPermission() {
      const latest = turns.at(-1)?.permission
      if (latest?.turnId) return { turnId: latest.turnId, permission: latest.permission }
    },
    planMode: () => savedPlanMode ?? turns.findLast(turn => turn.planMode)?.planMode,
    serviceTier: () => savedServiceTier,
    cancelledToolCalls: () => collection('cancelledToolCalls', turns.flatMap(turn =>
      turn.cancelledToolCalls?.map(call => ({ ...call, turnId: turn.id })) ?? [])),
    goalInputs: () => collection('goalInputs', Object.fromEntries(
      turns.filter(turn => turn.goalInput).map(({ id, goalInput }) => [id, goalInput]))),
    goalCompletions: () => collection('goalCompletions', Object.fromEntries(
      turns.filter(turn => turn.goalCompletion).map(({ id, goalCompletion }) => [id, goalCompletion]))),
  }

  function invalidateProjection() {
    for (const key of Object.keys(project)) pending.add(key)
    rebuildTurns = true
  }

  function readTurnChanges(changes) {
    if (rebuildTurns) {
      pendingTurns.clear()
      for (const id of turnDirectories.keys()) pendingTurns.set(id, null)
      for (const id of turnEnvironments.keys()) pendingTurns.set(id, null)
      for (const id of turnStats.keys()) pendingTurns.set(id, null)
      for (const id of turnModelCalls.keys()) pendingTurns.set(id, null)
      for (const id of turnContexts.keys()) pendingTurns.set(id, null)
      for (const id of turnImageViews.keys()) pendingTurns.set(id, null)
      for (const id of turnAgentMessages.keys()) pendingTurns.set(id, null)
      for (const turn of turns) if (turn.id) pendingTurns.set(turn.id, turn)
    }
    // 长轮次的每次调用只追加新响应。回退或换文件才覆盖已有序列。
    const calls = []
    for (const [id, turn] of pendingTurns) {
      if (!turn?.modelCalls) {
        if (turnModelCalls.delete(id)) calls.push([id, null])
        continue
      }
      updateExecutions(turn)
      const from = rebuildTurns ? 0 : turn.callsFrom
      if (from == null) continue
      turnModelCalls.set(id, turn.modelCalls)
      calls.push([id, structuredClone(turn.modelCalls.slice(from))])
      turn.callsFrom = undefined
    }
    if (calls.length) changes.turnModelCalls = Object.fromEntries(calls)
    rebuildTurns = false
    // 常规追加只核对涉及的轮次。回退和换文件时才重建，向客户端显式发送已删除的键。
    for (const [key, field, saved] of [['turnWorkingDirectories', 'cwd', turnDirectories], ['turnStats', 'stats', turnStats],
      ['turnEnvironments', 'environment', turnEnvironments], ['turnImageViews', 'imageViews', turnImageViews],
      ['turnContexts', 'timeline', turnContexts],
      ['turnAgentMessages', 'agentMessages', turnAgentMessages]]) {
      const updates = []
      for (const [id, turn] of pendingTurns) {
        const value = turn?.[field]
        if (isDeepStrictEqual(saved.get(id), value)) continue
        if (value === undefined) saved.delete(id)
        else saved.set(id, value)
        updates.push([id, value ?? null])
      }
      if (updates.length) changes[key] = Object.fromEntries(updates)
    }
    pendingTurns.clear()
  }

  function resetRollout() {
    plans.clear()
    weeklyReader = readRates && createWeeklyReader(attachWeight)
    forkedFromId = undefined
    settingsChanges = 0
    ownedPermission = legacyPermission = undefined
    savedPlanMode = undefined
    savedServiceTier = undefined
    recordedGoal = pendingGoalInput = undefined
    followsOwner = false
    permissionSequence = 0
    forgetImages(turns)
    turns = []
    pendingTurns.clear()
    pendingPlans.clear()
    pendingToolCalls.clear()
  }

  function fileCursor() {
    return { offset: 0, lineStart: 0, line: '', decoder: new StringDecoder('utf8') }
  }

  // history_base.thread_id 是旧日志 ID。多次回退时每段的截点只相对于该文件，
  // 先重放更早的前缀，再消费本段。活动文件的增量游标和图片位置始终独立。
  async function readPrefix(filePath, meta, files) {
    if (files && meta?.id !== threadId) throw new Error('Codex 回退日志不属于当前会话。')
    const base = meta?.history_base
    if (!base || meta.id !== threadId || historyProjectionId({ path: filePath, id: threadId }) === threadId) return
    const end = base.end_byte_offset
    if (!Number.isSafeInteger(end) || end <= 0) return
    try {
      const paths = files ?? await findThreadRollouts(filePath, threadId, signal)
      const path = paths.get(base.thread_id)
      if (!path) return
      paths.delete(base.thread_id)
      const { file, read } = await openRollout(path, signal)
      await using handle = file
      const prefix = fileCursor()
      await readRecords(path, read(0, end - 1), prefix, paths)
      if (prefix.lineStart !== end || (prefix.nextOrdinal != null && base.end_ordinal_exclusive != null
        && prefix.nextOrdinal !== base.end_ordinal_exclusive)) throw new Error('Codex 回退日志截点不符。')
    } catch (error) {
      if (files || signal.aborted) throw error
      // 旧段损坏时丢弃未核实的前缀，当前文件仍可独立提供用量。
      resetRollout()
    }
  }

  async function readRecords(filePath, chunks, position, files) {
    for await (const chunk of chunks) {
      position.offset += chunk.length
      // 只在新块里找换行。图片可能跨数百个块，反复切分已读前缀会产生平方级拷贝。
      const lines = position.decoder.write(chunk).split('\n')
      lines[0] = position.line + lines[0]
      position.line = lines.pop()
      for (const text of lines) {
        const start = position.lineStart
        position.lineStart += Buffer.byteLength(text) + 1
        const record = parseRecord(text)
        if (!start) await readPrefix(filePath, record?.type === 'session_meta' ? record.payload : undefined, files)
        // 旧格式可能没有序号。已知序号时，不参与统计的完整行也占一个位置。
        if (files && record?.ordinal != null) position.nextOrdinal = record.ordinal
        if (position.nextOrdinal != null) position.nextOrdinal++
        if (!record) continue
        consume(record, images && { path: filePath, start, end: position.lineStart - 2 })
      }
    }
  }

  async function scan(filePath, changesOnly) {
    signal.throwIfAborted()
    const { file, compressed, read } = await openRollout(filePath, signal)
    try {
      const { size, dev, ino, mtimeMs } = await file.stat()
      signal.throwIfAborted()
      // 压缩文件没有可续读的 JSONL 偏移。只在版本变化时重新解压，未变化时仍能补发周额度系数。
      const current = compressed ? `${dev}:${ino}:${size}:${mtimeMs}` : `${dev}:${ino}`
      const replaced = identity !== current || (!compressed && size < cursor.offset)
      if (replaced) {
        if (identity !== undefined) invalidateProjection()
        identity = current
        generation++
        resetRollout()
        cursor = fileCursor()
      }
      if (compressed ? replaced : size > cursor.offset) {
        await readRecords(filePath, compressed ? read() : read(cursor.offset, size - 1), cursor)
        weeklyReader?.estimatePending()
      }
      if (usageOnly) {
        pendingTurns.clear()
        return { turns, usage: project.tokenUsage(), rates: project.weeklyRates }
      }
      // 每种记录只标记自己影响的字段。上下文用量变动时无需遍历旧轮次或序列化其元数据。
      const changes = {}
      if (plans.size) pending.add('weeklyRates')
      for (const key of pending) {
        const value = project[key]()
        if (isDeepStrictEqual(value, previous[key])) continue
        if (value === undefined) delete previous[key]
        else previous[key] = value
        changes[key] = value ?? null
      }
      pending.clear()
      readTurnChanges(changes)
      if (!Object.keys(changes).length) return null
      return changesOnly ? changes : {
        ...previous, ...(turnDirectories.size && { turnWorkingDirectories: Object.fromEntries(turnDirectories) }),
        ...(turnEnvironments.size && { turnEnvironments: Object.fromEntries(turnEnvironments) }),
        ...(turnStats.size && { turnStats: Object.fromEntries(turnStats) }),
        ...(turnModelCalls.size && { turnModelCalls: structuredClone(Object.fromEntries(turnModelCalls)) }),
        ...(turnContexts.size && { turnContexts: Object.fromEntries(turnContexts) }),
        ...(turnImageViews.size && { turnImageViews: Object.fromEntries(turnImageViews) }),
        ...(turnAgentMessages.size && { turnAgentMessages: Object.fromEntries(turnAgentMessages) }),
      }
    } catch (error) {
      // 损坏的压缩帧可能已经解出完整行。撤销未发布的图片，下次从头读取。
      if (compressed) {
        forgetImages(turns)
        identity = null
      }
      throw error
    } finally {
      await file.close()
    }
  }

  return {
    // 仅供 Host 核实归属和去重，不向浏览器发送原生响应 ID。
    usageOwners: () => turns.map(({ id, rootTurnId, responseIds }) => ({ id, rootTurnId, responseIds })),
    read({ path: filePath = path, changesOnly = false } = {}) {
      // 元数据是可选的。缺失的旧文件不会中断通过 App Server 读取的聊天。
      queue = queue.then(() => scan(filePath, changesOnly)).catch(() => null)
      return queue
    },
  }
}
