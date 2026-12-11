export const acpAgentPresets = [
  { id: 'grok', name: 'Grok', command: 'grok', args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'], help: 'grokHelp' },
  { id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [], help: 'claudeHelp' },
  { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], help: 'antigravityHelp' },
]

/** 从可执行文件识别已知品牌，显示名称可以独立编辑。 */
export function acpAgentBrand(command = '') {
  const executable = command.trim().split(/[\\/]/u).at(-1).toLowerCase().replace(/\.(exe|cmd|bat)$/u, '')
  return acpAgentPresets.find(preset => preset.command === executable)?.id
}
