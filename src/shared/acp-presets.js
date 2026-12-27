export const acpAgentPresets = [
  { id: 'grok', name: 'Grok', connection: 'agent-host', command: 'grok', args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'], help: 'grokHelp' },
  { id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [], help: 'claudeHelp' },
  { id: 'antigravity', name: 'Antigravity', connection: 'web-ui', command: 'agy', args: ['acp'], help: 'antigravityHelp' },
  { id: 'opencode', name: 'OpenCode', connection: 'opencode', command: 'opencode', args: ['acp'], help: 'opencodeHelp' },
]

// 与 Hub 允许的父页面一致。远程浏览器的 loopback 并不指向 DSH Host。
export function hubParent(location) {
  return (location?.protocol === 'http:' || location?.protocol === 'https:')
    && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
}

/** ACP 允许按组返回选择项。默认值校验与菜单共用展开后的原生值。 */
export function optionChoices(option) {
  return option.type === 'select' ? option.options.flatMap(item => item.options ?? [item]) : []
}

/** 从可执行文件识别已知品牌，显示名称可以独立编辑。 */
export function acpAgentBrand(command = '') {
  const executable = command.trim().split(/[\\/]/u).at(-1).toLowerCase().replace(/\.(exe|cmd|bat)$/u, '')
  return acpAgentPresets.find(preset => preset.command === executable)?.id
}

/** Host 和设置页共用展示身份。命令只用于识别品牌，已有来源必须显式选择原生连接。 */
export function acpAgentSource({ id, name, command, connection }) {
  const native = connection && acpAgentPresets.find(preset => preset.connection === connection)
  const brand = native?.id ?? acpAgentBrand(command)
  return { id, name, ...(native && { connection }), ...(brand && { brand }) }
}
