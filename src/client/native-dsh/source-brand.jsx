import { BrandWordmark, FISH_LOGO_PATH, FISH_LOGO_VIEWBOX, IconAgentPresetOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import antigravityIcon from '../../../assets/antigravity-icon.svg'
import antigravityLogo from '../../../assets/antigravity-logo.svg'
import claudeIcon from '../../../assets/claude-icon.svg'
import claudeLogo from '../../../assets/claude-logo.svg'
import grokIcon from '../../../assets/grok-icon.svg'
import grokLogo from '../../../assets/grok-logo.svg'
import hubBadge from '../../../assets/harness-hub-badge.svg'
import hubIcon from '../../../assets/harness-hub-icon.svg'
import hubLogo from '../../../assets/harness-hub-logo.svg'
import openCodeIcon from '../../../assets/opencode-icon.svg'
import openCodeLogo from '../../../assets/opencode-logo.svg'
import { acpAgentPresets } from '../../shared/acp-presets.js'
import { CodexBrandMark, CodexBrandName } from './branding.jsx'

const builtInArtwork = new Map([
  ['dsh', { Logo: BrandWordmark, wordStart: 0, badgeStart: 103.348, badgeTop: 5.5, badgeWidth: 52 }],
  ['codex', { Logo: CodexBrandName, wordStart: 0, badgeStart: 68.25, badgeTop: 5.5, badgeWidth: 41 }],
  ['aggregate', { icon: hubIcon, logo: hubLogo, logoWidth: 146, wordStart: 30, badgeStart: 118, badge: hubBadge, badgeWidth: 26 }],
])
const agentArtwork = new Map([
  ['grok', { icon: grokIcon, logo: grokLogo, logoWidth: 128, wordStart: 30, badgeStart: 85.5, badgeTop: 6.5, badgeWidth: 41 }],
  ['claude', { icon: claudeIcon, logo: claudeLogo, logoWidth: 149, wordStart: 30, badgeStart: 106.3, badgeTop: 6.5, badgeWidth: 41 }],
  ['antigravity', { icon: antigravityIcon, logo: antigravityLogo, logoWidth: 189, wordStart: 30, badgeStart: 146, badgeTop: 6.5, badgeWidth: 41 }],
  ['opencode', { icon: openCodeIcon, logo: openCodeLogo, logoWidth: 182, wordStart: 30, badgeStart: 139, badgeTop: 6.5, badgeWidth: 41 }],
])
const presetNames = new Map(acpAgentPresets.map(({ id, name }) => [id, name]))

/** 共享来源图稿的尺寸。侧栏分开绘制图标、字标与徽标，以便独立播放交接。 */
export function sourceArtwork({ id, brand, kind }) {
  return (kind === 'acp' ? undefined : builtInArtwork.get(id)) ?? agentArtwork.get(brand)
}

export function sourceWordmarkArtwork(source) {
  const preset = presetNames.get(source.brand)
  if (preset === undefined || source.name === preset) return sourceArtwork(source)
}

/** 用原生会话行可直接居中的图形呈现来源，保留来源名称供辅助技术读取。 */
export function SourceMark({ source, size = 24, className }) {
  const { id, name, kind } = source
  const asset = sourceArtwork(source)?.icon
  if (asset) return <img src={asset} width={size} height={size} alt={name} title={name} className={className} draggable={false} />
  if (kind !== 'acp' && id === 'codex') return <CodexBrandMark size={size} title={name} className={className} />
  const fish = kind !== 'acp' && id === 'dsh'
  const { width, height } = fish ? FISH_LOGO_VIEWBOX : { width: size, height: size }
  return <svg width={size} height={size} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={name} className={className}>
    <title>{name}</title>
    {fish ? <path d={FISH_LOGO_PATH} fill="currentColor" /> : <IconAgentPresetOutlineRegular size={size} />}
  </svg>
}

/** 完整图稿用于新建会话空态。侧栏可用 artworkOnly 从同一幅图稿中裁出徽标。 */
export function SourceWordmark({ source, includeMark = true, artworkOnly = false }) {
  const art = artworkOnly ? sourceArtwork(source) : sourceWordmarkArtwork(source)
  if (!art) return <span data-codex-mode-word-text>{source.name}</span>
  if (art.logo) return <img src={art.logo} width={art.logoWidth} height={26} alt={source.name} draggable={false} />
  return <art.Logo includeMark={includeMark} />
}
