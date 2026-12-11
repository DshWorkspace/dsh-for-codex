import { installAggregateCodexFileUpload, installDraftFiles } from '../native-dsh/file-upload.js'
import { installFileReferences } from '../native-dsh/file-references.js'
import { installFileDownloads } from '../native-dsh/file-downloads.jsx'
import { installCodexFileScope } from '../native-dsh/dual-workspace-files.js'
import { installWorkspaceLinks } from '../native-dsh/workspace-links.jsx'
import { installSidebarTerminals } from '../native-dsh/sidebar-terminal.js'
import { installSessionExport } from '../native-dsh/session-export.jsx'
import { acpWorkspaceIdentity } from './workspace-id.js'

/** 单来源 ACP 页仍使用聚合页相同的带来源身份，复用同一套 DSH 控件和远程服务。 */
export function installAcpWorkspace(ctx) {
  installAggregateCodexFileUpload(ctx)
  installDraftFiles(ctx, acpWorkspaceIdentity)
  installCodexFileScope(ctx, true, true)
  installFileReferences(ctx, undefined, true)
  installFileDownloads(ctx)
  installWorkspaceLinks(ctx, acpWorkspaceIdentity)
  installSidebarTerminals(ctx, true)
  installSessionExport(ctx, undefined, () => undefined)
}
