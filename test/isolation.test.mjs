import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 隔离回归：2026-12-31 实测发现——测试只隔离了 DATA_DIR，但「事故 → 候选」队列固定在工作区 logs/ 下，
// 全量测试把临时目录里的伪事故写进了生产 logs/class-candidates.jsonl；在临时导出副本里跑 host 测试时，
// 自愈 sync-install-copy 又把真实安装副本覆盖成了那份临时副本。这里锁住两条边界。
const DATA = mkdtempSync(join(tmpdir(), 'si-isolation-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA

const { WORKSPACE, REPO_ROOT } = await import('../packages/core/lib/domains/hub/hub-metrics.mjs')
const { proposeFromIncidents, enqueuePendingCandidates, QUEUE } = await import('../packages/core/lib/incident-to-candidate.mjs')
const { latestTasks } = await import('../packages/core/lib/tasks.mjs')
const { canSyncInstallCopy } = await import('../packages/core/lib/self-heal.mjs')
const { isProductionScope } = await import('../packages/core/lib/closeout.mjs')

const prodQueue = join(WORKSPACE, 'logs', 'class-candidates.jsonl')
const sizeOf = (f) => { try { return statSync(f).size } catch { return -1 } }

test('事故 → 候选只写入传入队列，任务只写入 DATA_DIR，不碰生产候选队列', () => {
  const before = sizeOf(prodQueue)
  const q = join(DATA, 'queue', 'class-candidates.jsonl')
  const inc = { at: '2026-12-31T00:00:00.000Z', id: 'iso-test-incident', title: '隔离测试事故', rootCause: '仅测试', evidence: 'x', status: 'open' }
  const r = proposeFromIncidents({ incidents: [inc], queueFile: q })
  assert.equal(r.added.length, 1)
  assert.equal(r.queue, q)
  assert.ok(existsSync(q))
  assert.ok(latestTasks().some((t) => t.id === 'impl-candidate:' + r.added[0]), '任务应进 DATA_DIR 的执行队列')
  assert.equal(sizeOf(prodQueue), before, '生产候选队列不得被测试触碰')
  const r2 = proposeFromIncidents({ incidents: [inc], queueFile: q })
  assert.equal(r2.added.length, 0, '同一事故不重复生成')
})

test('enqueuePendingCandidates 给 proposed 候选补任务且保持幂等', () => {
  const q = join(DATA, 'queue2', 'class-candidates.jsonl')
  const r = proposeFromIncidents({ incidents: [{ at: '2026-12-31T00:00:00.000Z', id: 'iso-pending-1', title: 't', rootCause: 'r', status: 'open' }], queueFile: q })
  assert.equal(r.added.length, 1)
  const id = 'impl-candidate:' + r.added[0]
  const e = enqueuePendingCandidates({ queueFile: q })
  assert.equal(e.total, 1)
  assert.equal(latestTasks().filter((t) => t.id === id && ['pending', 'running'].includes(t.status)).length, 1)
})

test('sync-install-copy 只接受规范源码仓库：临时副本/其他路径一律拒绝', () => {
  const fake = mkdtempSync(join(tmpdir(), 'si-fake-repo-'))
  assert.equal(canSyncInstallCopy(fake), false)
  assert.equal(canSyncInstallCopy(REPO_ROOT), true, '从源码仓库运行时才允许同步安装副本')
  assert.equal(QUEUE, join(WORKSPACE, 'logs', 'class-candidates.jsonl'))
})

test('没有工作区布局时（CI 形态）：认带 .git 的规范仓库，归档副本仍拒绝', () => {
  const layout = mkdtempSync(join(tmpdir(), 'si-layout-'))
  const archive = mkdtempSync(join(tmpdir(), 'si-archive-'))
  const lib = join(process.cwd(), 'packages', 'core', 'lib')
  const code = [
    `import { canSyncInstallCopy } from ${JSON.stringify(pathToFileURL(join(lib, 'self-heal.mjs')).href)}`,
    `import { REPO_ROOT } from ${JSON.stringify(pathToFileURL(join(lib, 'domains', 'hub', 'hub-metrics.mjs')).href)}`,
    'console.log(JSON.stringify({ repo: canSyncInstallCopy(REPO_ROOT), archive: canSyncInstallCopy(process.argv[1]) }))',
  ].join('\n')
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code, archive], {
    env: { ...process.env, DSH_SELF_ITERATION_WORKSPACE: layout },
    encoding: 'utf8',
  })
  const r = JSON.parse(out.trim().split('\n').pop())
  assert.equal(r.repo, true, '真实 git 仓库应允许同步（CI runner 也走这条）')
  assert.equal(r.archive, false, '无 .git 的临时副本必须拒绝')
})

test('测试进程（DATA_DIR 已重定向）不处在生产作用域，closeout 不会写生产候选队列', () => {
  assert.equal(isProductionScope(WORKSPACE), false)
  assert.equal(isProductionScope(DATA), false)
})
