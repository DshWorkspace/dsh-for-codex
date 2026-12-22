import { build } from 'esbuild'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 独立命令只依赖 Node.js 和 agy。浏览器脚本作为代理的固定资源随同一个可执行文件交付。
export async function buildAgyHub(outdir) {
  const page = await build({
    entryPoints: ['src/agy-hub/page.js'], bundle: true, write: false, platform: 'browser', format: 'esm',
  })
  const outfile = join(outdir, 'agy-hub')
  const command = await build({
    entryPoints: ['src/agy-hub/main.mjs'], bundle: true, platform: 'node', format: 'esm',
    target: 'node24', outfile, write: false, metafile: true, banner: { js: `#!/usr/bin/env node
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)` },
    define: { AGY_HUB_PAGE: JSON.stringify(page.outputFiles[0].text) },
  })
  // 单文件分发时也保留实际打入的 protobufjs 及其依赖的许可声明。
  const packages = new Set(Object.keys(command.metafile.inputs)
    .map(path => path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))
  const notices = await Promise.all(Array.from(packages, async path => {
    const license = await readFile(join(path, 'LICENSE'), 'utf8')
    return '/*! ' + path.split('node_modules/').at(-1) + '\n' + license.trimEnd() + '\n*/'
  }))
  await mkdir(outdir, { recursive: true })
  await writeFile(outfile, command.outputFiles[0].text + notices.join('\n') + '\n')
  await chmod(outfile, 0o755)
}

if (import.meta.main) await buildAgyHub('dist')
