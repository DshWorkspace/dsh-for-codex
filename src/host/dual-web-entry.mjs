import pkg from '../../package.json' with { type: 'json' }
import { codexClientReloadEvent, conflictingClientPackages, installAggregateWorkspaceStorage, installCodexStorageScope, installCodexGraphSync,
  isolateNativeControllerEntries, nativeControllerPackages, selectCodexBoot } from '../shared/dual-web-entry.js'
import { webModeFor } from '../shared/web-mode.js'
import { createModeLoading, getModeBrandPieces, modeHandoffKey, modeHandoffStyles, showModeHandoff } from '../shared/web-mode-handoff.js'
import { webModeStatus } from './web-mode.mjs'
import { catalogCacheKey } from './catalog-cache.mjs'

function scriptValue(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

function addModeHead(table, status, peer, profile) {
  // 来宾的可见目录可随授权变化，只给当前 Profile 的所有者恢复本地目录缓存。
  if (peer?.principal.kind === 'owner' && profile?.dir) {
    status.workspaceCache = catalogCacheKey([profile.dir, process.env.DSH_CODEX_SOCKET, process.env.CODEX_HOME])
  }
  // 交接画面要先于 DSH 的 head 同步启动脚本，避免脚本尚未到达时露出空白页。
  table.unshift({ kind: 'style', text: `
      ${modeHandoffStyles}
      @media (prefers-reduced-motion: no-preference) {
        @view-transition { navigation: auto; }
        ::view-transition-old(root), ::view-transition-new(root) { animation-duration: 220ms; }
      }
    ` }, { kind: 'script', placement: 'head', text: `
      (() => {
        const status = ${scriptValue(status)};
        const url = new URL(location.href);
        const requested = url.searchParams.get('mode');
        status.mode = (${webModeFor.toString()})(status, requested);
        globalThis.__DSH_CODEX_WEB_MODE__ = status;
        ;(${showModeHandoff.toString()})(${scriptValue(modeHandoffKey)}, status.mode,
          ${getModeBrandPieces.toString()}, ${createModeLoading.toString()});
        window.addEventListener('pageswap', event => {
          if (!document.documentElement.hasAttribute('data-codex-mode-leaving')) event.viewTransition?.skipTransition();
        });
        if (status.standalone) {
          if (requested !== null && requested !== status.mode) {
            url.searchParams.set('mode', status.mode);
            history.replaceState(history.state, '', url);
          }
          try {
            if (status.mode === 'aggregate') (${installAggregateWorkspaceStorage.toString()})(window.localStorage, Storage.prototype);
            if (status.mode.startsWith('acp:')) (${installCodexStorageScope.toString()})(window.localStorage, Storage.prototype, status.mode);
          } catch {}
        }
      })();
  ` })
}

/** 在本页地址固定入口，装配对应的原生、Codex 或 ACP 会话来源。 */
export function installDualWebEntry(ctx, state, getAcpSources = () => ({})) {
  ctx.inject(['webServer', 'clientModules'], scope => scope.on('webserver/index-inject', (table, peer) => {
    const codexBoot = scriptValue(selectCodexBoot(scope.clientModules.graphFor(peer.principal)))
    addModeHead(table, webModeStatus(state, undefined, getAcpSources()), peer, ctx.get('profileContext'))
    table.push({ kind: 'script', placement: 'body', text: `
      (() => {
        const status = globalThis.__DSH_CODEX_WEB_MODE__;
        const url = new URL(location.href);
        if (status.exclusive || url.searchParams.get('mode') !== status.mode) {
          url.searchParams.set('mode', status.mode);
          if (url.href !== location.href) history.replaceState(history.state, '', url);
        }
        if (status.mode === 'dsh') return;
        const aggregate = status.mode === 'aggregate';
        if (!aggregate) globalThis.__DSH_BOOT__ = ${codexBoot};
        const boot = globalThis.__DSH_BOOT__;
        const controllers = ${scriptValue(nativeControllerPackages)};
        const excluded = new Set(${scriptValue([...conflictingClientPackages])});
        ;(${installCodexGraphSync.toString()})(globalThis.__ModuleLoader__, boot, ${scriptValue(pkg.name)},
          aggregate ? graph => graph : graph => (${selectCodexBoot.toString()})(graph, excluded), () => {
            status.reloadRequired = true;
            window.dispatchEvent(new Event(${scriptValue(codexClientReloadEvent)}));
          }, aggregate ? Object.values(controllers) : [], aggregate ? entries => {
            globalThis.__DSH_NATIVE_CONTROLLER_SCOPES__ = (${isolateNativeControllerEntries.toString()})(entries, controllers);
          } : undefined);
        try {
          if (aggregate) (${installAggregateWorkspaceStorage.toString()})(window.localStorage, Storage.prototype);
          globalThis.__DSH_RESUME_TERMINAL_CLOSES__ =
            (${installCodexStorageScope.toString()})(window.localStorage, Storage.prototype, status.mode);
        } catch {}
      })();
    ` })
  }))
}

/** 极简入口沿用自身启动图和存储键，在页面启动时选择已启用的 ACP 来源。 */
export function installStandaloneAcpEntry(ctx, getAcpSources) {
  ctx.inject(['webServer'], scope => scope.on('webserver/index-inject', (table, peer) => {
    addModeHead(table, webModeStatus(undefined, undefined, getAcpSources()), peer, ctx.get('profileContext'))
  }))
}
