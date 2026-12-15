import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import * as paths from '../src/host/workspace-paths.mjs'
import { groupThreads } from '../src/client/workspaces.js'

test('把大小写路径别名归一到同一真实目录，保留 Linux 上不同的目录身份', async t => {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime', 'paths-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const project = join(directory, 'ModernInputSystem')
  const alias = join(directory, 'moderninputsystem')
  const separate = join(directory, 'MODERNINPUTSYSTEM')
  const missing = join(directory, 'modernInputSystem')
  await mkdir(project)
  await symlink(project, alias, 'dir')
  await mkdir(separate)

  const workspacePaths = await paths.resolveWorkspacePaths([alias, project, separate, missing])
  assert.equal(workspacePaths[alias], project)
  assert.equal(workspacePaths[project] ?? project, project)
  assert.equal(workspacePaths[separate] ?? separate, separate)
  assert.equal(workspacePaths[missing], undefined)

  const threads = [
    { id: 'a', cwd: alias },
    { id: 'b', cwd: project },
    { id: 'c', cwd: separate },
  ]
  const groups = groupThreads(threads, [], workspacePaths)
  assert.deepEqual(groups.map(([, group]) => [group.name, group.threads.map(thread => thread.id)]), [
    ['ModernInputSystem', ['a', 'b']],
    ['MODERNINPUTSYSTEM', ['c']],
  ])
  assert.equal(groups[0][1].threads[0].cwd, alias)
})

test('聚合接口返回已确认的真实目录，Codex 原生目录保留链接路径', async t => {
  await mkdir('.runtime', { recursive: true })
  const directory = await mkdtemp(join(process.cwd(), '.runtime', 'aggregate-paths-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const project = join(directory, 'Workspace')
  const child = join(project, 'child')
  const alias = join(directory, 'Symlink')
  const separate = join(directory, 'WORKSPACE')
  const file = join(directory, 'file')
  const missing = join(directory, 'missing')
  await mkdir(child, { recursive: true })
  await mkdir(separate)
  await symlink(child, alias, 'dir')
  await writeFile(file, '')

  const route = paths.createAggregateWorkspacePathsRoute()
  const linkParent = `${alias}/..`
  const response = await route.fetch(new Request('http://host.test/api/aggregate/workspace-paths', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paths: [project, child, alias, linkParent, separate, missing, file, 'relative', null] }),
  }))

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { paths: {
    [project]: project, [child]: child, [alias]: child, [linkParent]: project, [separate]: separate,
    [missing]: null, [file]: null,
  } })
  assert.deepEqual(await paths.resolveWorkspacePaths([alias, child]), {})
})
