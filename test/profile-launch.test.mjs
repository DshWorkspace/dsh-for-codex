import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const project = fileURLToPath(new URL('../', import.meta.url))
const dshManifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const savedSetting = '- id: ui-conversation\n  config:\n    busyEnterBehavior: steer\n'
const fileActions = { id: 'ui-file-actions', name: '@deepseek-ai/dsh-client-ui-file-actions' }
const pluginName = 'dsh-for-codex'
const restoredWebEntries = [
  'client-hmr', 'plugin-inventory', 'ui-plugin-manager', 'ui-shortcuts',
  'message-quotes', 'ui-secret-mask', 'remote-connection',
  'terminal-controller', 'ui-sidebar-terminal',
  'ui-responsive', 'ui-react', 'ui-slots', 'ui-primitives', 'ui-dockkit', 'ui-directory-picker-native',
]

async function fixture(t) {
  await mkdir(join(project, '.runtime'), { recursive: true })
  const root = await mkdtemp(join(project, '.runtime', 'profile-launch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const runtime = join(root, '.runtime')
  const profile = join(runtime, 'dsh', 'profiles', 'codex')
  const patch = join(profile, 'cordis.patch.yml')
  const launcher = join(root, 'scripts', 'start.mjs')
  const { bin } = JSON.parse(await readFile(dshManifest, 'utf8'))
  await mkdir(join(root, 'scripts'))
  await mkdir(join(root, 'profile'))
  for (const file of ['scripts/start.mjs', 'package.json', 'profile/cordis.patch.yml']) {
    await copyFile(join(project, file), join(root, file))
  }
  // 配置预览经过真实的启动器和 DSH 配置加载流程，但不会启动 Web 服务。
  const dump = (...args) => execFileSync(process.execPath, [launcher, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DSH_CODEX_DSH_BIN: join(dirname(dshManifest), bin.dsh) },
  })
  return { root, runtime, profile, patch, dump }
}

test('默认启动保留旧 Profile 的配置和已保存的网页设置', { skip: process.platform === 'win32' }, async t => {
  const { root, profile, patch, dump } = await fixture(t)
  const manifest = join(profile, 'package.json')
  const previousManifest = JSON.stringify({
    name: 'dsh-codex-profile',
    description: 'Persistent profile',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  })
  const defaults = await readFile(join(root, 'profile', 'cordis.patch.yml'), 'utf8')
  const omitted = new Set(['ui-goal', 'ui-sidebar-files', fileActions.id, ...restoredWebEntries])
  const previousDefaults = parseEntryYaml(defaults).map(patch => patch.insert ? {
    insert: patch.insert.filter(entry => !omitted.has(entry.id)).map(entry => entry.id === 'directory-picker'
      ? { ...entry, name: '@deepseek-ai/dsh-host-directory-picker-browse' } : entry),
  } : patch)
  const customEntry = { id: 'local-entry', name: './local.mjs', config: { label: 'local' } }
  const previousPatch = stringifyEntryYaml([...previousDefaults, { insert: [customEntry] }])
    + savedSetting + '- id: ui-sidebar-files\n  disabled: true\n'
  await mkdir(profile, { recursive: true })
  await writeFile(manifest, previousManifest)
  await writeFile(patch, previousPatch)

  const config = dump('--dump-config')
  assert.match(config, /busyEnterBehavior: steer/)
  assert.match(config, /name: ['"]?@deepseek-ai\/dsh-client-ui-goal/)
  assert.deepEqual(parseEntryYaml(config).find(entry => entry.id === fileActions.id), fileActions)
  assert.deepEqual(parseEntryYaml(config).find(entry => entry.id === 'ui-sidebar-files'), {
    id: 'ui-sidebar-files', name: '@deepseek-ai/dsh-client-ui-sidebar-files', disabled: true,
  })
  const effective = parseEntryYaml(config)
  assert.deepEqual(effective.filter(entry => entry.id === 'directory-picker'), [
    { id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-auto' },
  ])
  for (const id of restoredWebEntries) {
    assert.equal(effective.filter(entry => entry.id === id && entry.disabled !== true).length, 1, id)
  }
  const registered = JSON.parse(await readFile(manifest, 'utf8'))
  const source = registered.dependencies?.[pluginName]
  assert.match(source ?? '', /^link:/)
  assert.equal(resolve(profile, source.slice('link:'.length)), root)
  assert.equal(registered.description, JSON.parse(previousManifest).description)
  assert.deepEqual(registered.dsh.profile.bundles, ['@deepseek-ai/dsh-base', pluginName])
  const backup = join(profile, 'cordis.patch.before-codex-bundle.yml')
  assert.equal(await readFile(backup, 'utf8'), previousPatch)
  const migrated = await readFile(patch, 'utf8')
  assert.deepEqual(parseEntryYaml(migrated).find(layer => layer.insert)?.insert, [customEntry])

  // 模拟写入迁移补丁后、登记组合包前中断，下一次启动可继续完成迁移。
  await rename(backup, backup + '.pending')
  await writeFile(manifest, previousManifest)
  assert.deepEqual(parseEntryYaml(dump('--dump-config')).filter(entry => entry.id === pluginName), [
    { id: pluginName, name: pluginName },
  ])
  assert.equal(await readFile(patch, 'utf8'), migrated)
  assert.equal(await readFile(backup, 'utf8'), previousPatch)
})

test('开发 Profile 用改名后的源码包装配旧插件的配置', { skip: process.platform === 'win32' }, async t => {
  const { root, profile, patch, dump } = await fixture(t)
  const oldPluginName = 'dsh-chatgpt'
  const manifest = join(profile, 'package.json')
  const existingDependency = { 'another-plugin': 'link:../../another-plugin' }
  const previousManifest = JSON.stringify({ name: 'dsh-chatgpt-profile',
    dependencies: { ...existingDependency, [pluginName]: 'link:../../../..' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  })
  const defaults = parseEntryYaml(await readFile(join(root, 'profile', 'cordis.patch.yml'), 'utf8'))
  const previousPatch = stringifyEntryYaml(defaults.map(layer => layer.insert ? {
    ...layer, insert: layer.insert.map(entry => entry.id === pluginName
      ? { ...entry, id: oldPluginName, name: oldPluginName } : entry),
  } : layer)) + `- id: ${oldPluginName}\n  config:\n    sharedWeb: false\n` + savedSetting
  await mkdir(profile, { recursive: true })
  await writeFile(manifest, previousManifest)
  await writeFile(patch, previousPatch)

  const effective = parseEntryYaml(dump('--dump-config'))
  assert.equal(effective.some(entry => entry.id === oldPluginName), false)
  assert.deepEqual(effective.filter(entry => entry.name === pluginName && entry.disabled !== true), [
    { id: pluginName, name: pluginName, config: { sharedWeb: false } },
  ])
  assert.equal(effective.find(entry => entry.id === 'ui-conversation').config.busyEnterBehavior, 'steer')
  const registered = JSON.parse(await readFile(manifest, 'utf8'))
  const source = registered.dependencies?.[pluginName]
  assert.match(source ?? '', /^link:/)
  assert.equal(resolve(profile, source.slice('link:'.length)), root)
  assert.deepEqual(registered.dependencies, { ...existingDependency, [pluginName]: source })
  assert.deepEqual(registered.dsh.profile.bundles, ['@deepseek-ai/dsh-base', pluginName])
})

test('沿用旧启动器清单中已启用的源码组合包，并迁移条目覆盖', { skip: process.platform === 'win32' }, async t => {
  const { profile, patch, dump } = await fixture(t)
  await mkdir(profile, { recursive: true })
  const manifest = join(profile, 'package.json')
  await writeFile(manifest, JSON.stringify({
    name: 'dsh-chatgpt-profile',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@lingsamuel/dsh-codex'] } },
  }))
  await writeFile(patch, '- id: dsh-codex\n  name: "@lingsamuel/dsh-codex"\n  config:\n    sharedWeb: false\n')
  const effective = parseEntryYaml(dump('--dump-config'))
  assert.deepEqual(effective.filter(entry => entry.id === pluginName), [
    { id: pluginName, name: pluginName, config: { sharedWeb: false } },
  ])
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).dsh.profile.bundles, ['@deepseek-ai/dsh-base', pluginName])
})

test('临时 Profile 加载插件默认配置，并在进程退出后清理', { skip: process.platform === 'win32' }, async t => {
  const { root, runtime, profile, patch, dump } = await fixture(t)
  assert.equal(parseEntryYaml(dump('--dump-default-config')).find(entry => entry.id === pluginName)?.name, pluginName)
  const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  const source = manifest.dependencies?.[pluginName]
  assert.match(source ?? '', /^link:/)
  assert.equal(resolve(profile, source.slice('link:'.length)), root)
  await writeFile(patch, savedSetting)
  assert.match(dump('--dump-config'), /busyEnterBehavior: steer/)

  const freshConfig = dump('--fresh-profile', '--dump-config')
  assert.equal(parseEntryYaml(freshConfig).find(entry => entry.id === pluginName)?.name, pluginName)
  assert.doesNotMatch(freshConfig, /busyEnterBehavior: steer/)
  assert.deepEqual(parseEntryYaml(freshConfig).find(entry => entry.id === fileActions.id), fileActions)
  assert.deepEqual(parseEntryYaml(freshConfig).find(entry => entry.id === 'ui-sidebar-files'), {
    id: 'ui-sidebar-files', name: '@deepseek-ai/dsh-client-ui-sidebar-files',
  })
  assert.throws(() => dump('--fresh-profile', '--dump-config', '--dump-default-config'), { status: 1 })
  assert.deepEqual(await readdir(runtime), ['dsh'])
  assert.equal(await readFile(patch, 'utf8'), savedSetting)
})
