// 只认原生回执头。终端输出、模型文字和日志中的文件路径均不能声明后台任务。
export function antigravityLaunch(sessionId, row, call) {
  const { title, rawInput, toolCallId } = call
  if ((title === 'run_command' || title === 'schedule') && row.status === 'RUNNING') {
    const id = /^(?:Created At: [^\n]+\n)?Tool is running as a background task with task id: (\S+)/.exec(row.content)?.[1]
    if (id === sessionId + '/task-' + row.step_index) {
      if (title === 'schedule') {
        // 守护计划可以在本轮结束后继续。任务列表只显示时间规则，不复制唤醒提示词。
        if (rawInput?.IsDaemon === true) return
        const rule = rawInput?.CronExpression || (rawInput?.DurationSeconds && rawInput.DurationSeconds + 's')
        return { kind: 'task', id, toolCallId, command: rule ? 'schedule ' + rule : title,
          schedule: { step: row.step_index, time: Date.parse(row.created_at) } }
      }
      return { kind: 'task', id, toolCallId, command: rawInput?.CommandLine || rawInput?.toolSummary }
    }
  }
  if (title === 'invoke_subagent' && row.status === 'DONE') {
    const id = /^(?:Created At: [^\n]+\nCompleted At: [^\n]+\n)?Created the following subagent:\s*\{\s*"conversationId":\s*"([\w-]+)"/.exec(row.content)?.[1]
    if (id && id !== sessionId) return { kind: 'child', id, toolCallId, command: rawInput?.Role || rawInput?.TypeName }
  }
}

/** 只解析原生消息信封。任务通知按首行判断，父级委派保留完整的多行正文。 */
export function antigravityMessage(row) {
  if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM') return
  const header = /^(?:[^\n]*\n\s*)?<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=/.exec(row.content)
  if (!header) return
  const body = row.content.slice(header[0].length)
  const end = /\r?\n<\/SYSTEM_MESSAGE>\s*$/.exec(body)
  return { sender: header[1], text: body.split(/\r?\n/, 1)[0], body: end && body.slice(0, end.index) }
}

/** 结束通知可以跨过多条输入，仍更新发起调用。子智能体发消息未必已经退出，另查原生空闲状态。 */
export function antigravityNotification(row, jobs, emit, { sender, text }) {
  function finish(job, status, rawOutput) {
    if (!job || job.result) return false
    const result = { sessionUpdate: 'tool_call_update', toolCallId: job.toolCallId, status, rawOutput }
    jobs.set(job.id, { ...job, result, wake: row.step_index })
    if (job.kind === 'task') emit(result)
    return true
  }
  if (sender === 'system') {
    if (text.startsWith('[Notice] All your subagents and background tasks have been stopped due to server restart.')) {
      for (const job of jobs.values()) finish(job, 'cancelled', 'Antigravity 服务重启，任务已停止。')
      return false
    }
    const id = /^Subagent ([\w-]+) has gone idle\./.exec(text)?.[1]
    if (jobs.get(id)?.kind === 'child') return finish(jobs.get(id), 'completed')
    return false
  }
  const job = jobs.get(sender)
  if (!job || job.result) return false
  // 定时通知的发送者能确认唤醒。正文由计划指定，不能按命令退出回执解析。
  if (job.schedule) return true
  if (job.kind === 'child') {
    jobs.set(sender, { ...job, wake: row.step_index })
    return true
  }
  const message = /^Task id "([^"]+)" (finished|was canceled) with result:$/.exec(text)
  if (!message || message[1] !== sender) return false
  const exit = /\nDuration: [\dhms. ]+\r?\nCommand exited with code (-?\d+)\./.exec(row.content)
  const status = message[2] === 'was canceled' ? 'cancelled' : exit && exit[1] !== '0' ? 'failed' : 'completed'
  return finish(job, status, exit?.[0].trim() ?? 'Task id "' + sender + '" ' + message[2])
}

export function antigravityTasks(jobs, runningSchedules) {
  const tasks = []
  for (const { kind, id, command, result, schedule } of jobs.values()) {
    if (schedule && runningSchedules && !runningSchedules.has(id)) continue
    if (!result) tasks.push({ kind, id, command, canStop: false, ...(schedule && { scheduled: true }) })
  }
  return tasks
}
