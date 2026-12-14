import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import pkg from '../package.json' with { type: 'json' }

const root = fileURLToPath(new URL('../', import.meta.url))
const runtime = join(root, '.runtime')
const pluginName = pkg.name
const previousPluginIds = new Map([
  ['dsh-chatgpt', 'dsh-chatgpt'],
  ['dsh-codex', 'dsh-codex'],
  ['@lingsamuel/dsh-codex', 'dsh-codex'],
])
const profileName = 'codex'
const argv = process.argv.slice(2)
const delimiter = argv.indexOf('--')
const options = delimiter === -1 ? argv : argv.slice(0, delimiter)
const fresh = options.includes('--fresh-profile')
const dshArgs = [...options.filter(arg => arg !== '--fresh-profile'), ...argv.slice(options.length)]

function previousSourceBundles({ dsh, dependencies }) {
  return (dsh?.profile?.bundles ?? []).filter(name => previousPluginIds.has(name)
    && !Object.hasOwn(dependencies ?? {}, name))
}

async function migrateLegacyPatch(home, path, pendingBackup, oldBundles) {
  if (!existsSync(path)) return
  const { composeEntries, loadOptionalPatches, loadOverlayPatches } = await import('@deepseek-ai/dsh-app-boot')
  const { parseEntryYaml, stringifyEntryYaml } = await import('@deepseek-ai/cordis-plugin-include')
  // 保留自定义条目的相对路径，避免把开发配置绑定到当前检出位置。
  const original = await readFile(path, 'utf8')
  const patches = parseEntryYaml(original)
  const sourceRows = patches.flatMap(patch => patch.id ? [] : patch.insert ?? [])
    .filter(entry => entry.name === pluginName || previousPluginIds.has(entry.name))
  const current = sourceRows.some(entry => entry.id === pluginName && entry.name === pluginName)
  const oldIds = new Set(sourceRows.filter(entry => entry.id !== pluginName || entry.name !== pluginName).map(entry => entry.id))
  const oldBundleIds = new Set(oldBundles.map(name => previousPluginIds.get(name)))
  if (!sourceRows.length && !oldBundleIds.size) return

  const defaults = composeEntries([loadOverlayPatches('dsh', join(root, 'profile', 'cordis.patch.yml'))])
  const byId = new Map(defaults.map(entry => [entry.id, entry]))
  const migrated = patches.flatMap(patch => {
    if (!patch.insert || patch.id) {
      if (patch.name && patch.name !== pluginName && !previousPluginIds.has(patch.name)) return [patch]
      if (oldIds.has(patch.id)) return []
      if (oldBundleIds.has(patch.id)) return [{ ...patch, id: pluginName, ...(patch.name && { name: pluginName }) }]
      return [patch]
    }
    const insert = []
    const overrides = []
    for (const entry of patch.insert) {
      const { id, name, ...options } = entry
      if (oldIds.has(id) && (name === pluginName || previousPluginIds.has(name))) continue
      const base = byId.get(id)
      // 旧极简配置把浏览器后端直接写进默认行。迁移时交给当前组合选择后端，保留原有覆盖。
      const oldPicker = id === 'directory-picker' && name === '@deepseek-ai/dsh-host-directory-picker-browse'
      if (!base || (base.name !== name && !oldPicker)) {
        insert.push(entry)
        continue
      }
      const changes = Object.entries(options).filter(([key, value]) => !isDeepStrictEqual(value, base[key]))
      if (changes.length) overrides.push({ id, name: base.name, ...Object.fromEntries(changes) })
    }
    return [...insert.length ? [{ ...patch, insert }] : [], ...overrides]
  })
  if (oldIds.size && !current) {
    const homePatch = loadOptionalPatches('dsh', join(home, 'cordis.patch.yml')) ?? []
    const previous = composeEntries([patches, homePatch]).filter(entry => oldIds.has(entry.id)
      && (entry.name === pluginName || previousPluginIds.has(entry.name)))
    const oldEntry = previous.find(entry => entry.name === pluginName)
      ?? previous.find(entry => entry.disabled !== true) ?? previous[0]
    if (oldEntry) migrated.push({ ...oldEntry, id: pluginName, name: pluginName })
  }
  if (isDeepStrictEqual(patches, migrated)) return
  if (!existsSync(pendingBackup)) await writeFileAtomic(pendingBackup, original, { mode: 0o600 })
  await writeFileAtomic(path, stringifyEntryYaml(migrated), { mode: 0o600 })
}

async function prepareProfile(home) {
  const profile = join(home, 'profiles', profileName)
  const modules = join(profile, 'node_modules')
  const plugin = join(modules, pluginName)
  await mkdir(dirname(plugin), { recursive: true })
  try {
    await symlink(root, plugin, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (error.code !== 'EEXIST' || await realpath(plugin) !== await realpath(root)) throw error
  }

  const manifest = join(profile, 'package.json')
  const patch = join(profile, 'cordis.patch.yml')
  const backup = join(profile, 'cordis.patch.before-codex-bundle.yml')
  const pendingBackup = backup + '.pending'
  const { readProfileManifest } = await import('@deepseek-ai/dsh-app-boot')
  if (existsSync(manifest)) {
    const saved = readProfileManifest('dsh', profile)
    if (Object.hasOwn(saved.dependencies ?? {}, pluginName)
      && saved.dsh?.profile?.bundles?.includes(pluginName) && !existsSync(pendingBackup)
      && !previousSourceBundles(saved).length) return
  }

  const sourceDependency = `link:${relative(profile, root).split(sep).join('/')}`
  const { saveManifest } = await import('@deepseek-ai/dsh-plugin-manager/operations')
  // 与 DSH 插件管理操作共用写锁。先移除重复插入，启动中断可根据待完成的备份继续启用组合包。
  await withFileLock(manifest, async () => {
    const existing = existsSync(manifest)
    const saved = existing ? readProfileManifest('dsh', profile) : {
      name: `${pluginName.split('/').at(-1)}-profile`,
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', pluginName] } },
    }
    const bundles = saved.dsh?.profile?.bundles ?? []
    const oldBundles = previousSourceBundles(saved)
    if (existing && (!bundles.includes(pluginName) || oldBundles.length)) {
      await migrateLegacyPatch(home, patch, pendingBackup, oldBundles)
    }
    const migrated = existsSync(pendingBackup)
    const select = migrated && !bundles.includes(pluginName)
    if (select || oldBundles.length) {
      const selected = oldBundles.length
        ? bundles.map(name => oldBundles.includes(name) ? pluginName : name)
          .filter((name, index, list) => name !== pluginName || index === list.indexOf(name))
        : [...bundles, pluginName]
      saved.dsh = { ...saved.dsh, profile: { ...saved.dsh?.profile, bundles: selected } }
    }
    const register = !Object.hasOwn(saved.dependencies ?? {}, pluginName)
    if (register) saved.dependencies = { ...saved.dependencies, [pluginName]: sourceDependency }
    if (register || select || oldBundles.length) {
      await saveManifest(profile, saved)
    }
    if (migrated) await rename(pendingBackup, backup)
  })
}

await mkdir(runtime, { recursive: true })
const home = fresh ? await mkdtemp(join(runtime, 'dsh-fresh-')) : join(runtime, 'dsh')
try {
  await prepareProfile(home)
  const executable = process.env.DSH_CODEX_DSH_BIN || 'dsh'
  const child = spawn(executable, ['--profile', profileName, ...dshArgs], {
    cwd: root,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_CODEX_CACHE_DIR: process.env.DSH_CODEX_CACHE_DIR ?? join(fresh ? home : runtime, 'cache'),
    },
    stdio: 'inherit',
    // POSIX 终端会向前台进程组广播 Ctrl+C，由启动脚本向 DSH 转发一次。
    detached: process.platform !== 'win32',
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => child.kill(signal))
  }
  const [code] = await once(child, 'close')
  process.exitCode = code ?? 1
} catch (error) {
  console.error(`无法启动 DSH：${error.message}`)
  process.exitCode = 1
} finally {
  if (fresh) await rm(home, { recursive: true, force: true })
}
