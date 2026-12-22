import { buildAgyHub } from './build-agy-hub.mjs'
import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshTrajectorySource } from './dsh-trajectory.mjs'
import { patchedDshSource } from './patched-dsh-source.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outdir = process.argv[2] ?? 'dist'
const { name } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
const scheduleFork = new URL('../forks/dsh-schedule-for-codex/', import.meta.url)
const scheduleLicense = (await readFile(new URL('LICENSE', scheduleFork), 'utf8')).trimEnd()
const primitives = '@deepseek-ai/dsh-client-ui-primitives'
const clientLicenses = await Promise.all([
  '@deepseek-ai/dsh-client-ui-approval', '@deepseek-ai/dsh-client-ui-attachment', '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-message-feedback', '@deepseek-ai/dsh-client-ui-tool', '@deepseek-ai/dsh-client-ui-trajectory',
  '@deepseek-ai/dsh-client-ui-workspace', '@deepseek-ai/dsh-experimental-client-ui-stats',
  '@deepseek-ai/dsh-client-ui-sidebar-browser', primitives,
].map(async name => {
  const notice = await readFile(new URL('./LICENSE', import.meta.resolve(`${name}/package.json`)), 'utf8')
  return `/*! ${name}\n${notice.trimEnd()}\n*/`
}))
clientLicenses.push(`/*! @deepseek-ai/dsh-client-ui-schedule\n${scheduleLicense}\n*/`)

const client = await build({
  absWorkingDir: root,
  nodePaths: [fileURLToPath(new URL('../node_modules/', import.meta.url))],
  entryPoints: ['src/client/plugin.jsx'],
  outfile: join(outdir, 'client.js'),
  bundle: true,
  format: 'cjs',
  jsx: 'automatic',
  loader: { '.svg': 'dataurl' },
  alias: {
    // DSH 时间模块从 rrule 的 CommonJS 入口读取默认导出。
    rrule: 'rrule/dist/es5/rrule.js',
    // 原生组件由宿主提供，源码里的行内图标样式随插件编译。
    [primitives + '/src']: fileURLToPath(new URL('./src/', import.meta.resolve(primitives + '/package.json'))),
  },
  plugins: [await dshTrajectorySource(), await patchedDshSource('@deepseek-ai/dsh-client-ui-conversation', './dsh-queue.patch'),
    await patchedDshSource('@deepseek-ai/dsh-client-ui-attachment', './dsh-message-image.patch'),
    await patchedDshSource('@deepseek-ai/dsh-experimental-client-ui-stats', './dsh-stats.patch')],
  platform: 'browser',
  write: false,
  external: [
    'react',
    'react-dom',
    'react/jsx-runtime',
    '@tanstack/react-virtual',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    primitives,
  ],
  banner: {
    js: `${clientLicenses.join('\n')}\nwindow.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => { const module = { exports: {} };`,
  },
  footer: { js: 'return module.exports; }' },
})
const clientEntry = client.outputFiles.find(file => file.path.endsWith('.js'))
const clientStyles = client.outputFiles.find(file => file.path.endsWith('.css'))
// DSH 渲染器负责安装和卸载原生设置组件随包导出的 CSS。
const styleMeta = clientStyles ? `, meta: () => ({ stylesheets: { 'client.css': { text: () => ${JSON.stringify(clientStyles.text)} } } })` : ''
await mkdir(dirname(clientEntry.path), { recursive: true })
await writeFile(clientEntry.path, `${clientEntry.text.trimEnd()}${styleMeta} });\n`)

await build({
  absWorkingDir: root,
  entryPoints: [fileURLToPath(new URL('host/index.ts', scheduleFork))],
  outfile: join(outdir, 'dsh-schedule-for-codex.mjs'),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  external: ['@deepseek-ai/dsh-storage-domain'],
  banner: { js: `/*! @deepseek-ai/dsh-schedule\n${scheduleLicense}\n*/
import { createRequire } from 'node:module'
const hostRequire = createRequire(import.meta.url)
export function createScheduleForCodex(storageDomain, ctx, delivery, changed, domainName) {
  const module = { exports: {} }
  const require = id => id === '@deepseek-ai/dsh-storage-domain' ? storageDomain : hostRequire(id)` },
  footer: { js: '  return new module.exports.ScheduleService(ctx, {}, delivery, changed, domainName)\n}' },
})

// 新版 DSH 随包发布搜索模块的 TypeScript 源码，由项目构建产出 Host 可加载的 JavaScript。
await build({
  absWorkingDir: root,
  entryPoints: {
    'file-reference-search': fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-file-reference-local/src/search.ts')),
    'session-markdown': 'src/host/session-markdown.mjs',
  },
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  format: 'esm',
  platform: 'node',
})

// 媒体路由与正在运行的 DSH 文件系统须共用 FsError，才能保留原版错误响应。
await build({
  absWorkingDir: root,
  entryPoints: [fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-api-session-controller/src/media-references.ts'))],
  outfile: join(outdir, 'session-media-references.mjs'),
  bundle: true,
  format: 'cjs',
  platform: 'node',
  external: ['@deepseek-ai/dsh-fs'],
  banner: { js: `import { createRequire } from 'node:module'
const hostRequire = createRequire(import.meta.url)
export function createSessionMediaReferences(fileSystem) {
  const module = { exports: {} }
  const require = id => id === '@deepseek-ai/dsh-fs' ? fileSystem : hostRequire(id)` },
  footer: { js: '  return module.exports.SessionMediaReferences\n}' },
})

await buildAgyHub(outdir)
