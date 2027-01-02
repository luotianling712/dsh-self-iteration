import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// v4.2 P0：执行队列的隔离测试（data-dir 在 import 时读 env）。
const DATA = mkdtempSync(join(tmpdir(), 'si-tasks-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const T = await import('../packages/core/lib/tasks.mjs')

test('P0：入队幂等，同 id 不重复开新待办', () => {
  assert.ok(T.enqueue({ id: 'host-fingerprint', kind: 'runtime', severity: 'high', title: 't1', action: 'reload' }).id)
  assert.equal(T.enqueue({ id: 'host-fingerprint', kind: 'runtime', severity: 'high', title: 't1' }).skipped, 'duplicate')
})

test('P0：停机线——24 小时内同 id 失败 3 次后拒绝再入队', () => {
  assert.ok(T.enqueue({ id: 'stop-x', kind: 'runtime', severity: 'high', title: 'x' }).id)
  for (let i = 0; i < 3; i++) T.markFailed('stop-x', { error: 'e' + i })
  assert.equal(T.enqueue({ id: 'stop-x', kind: 'runtime', severity: 'high', title: 'x' }).skipped, 'stopline')
})

test('P0：pending 只含 open；markDone 后退出队列', () => {
  T.enqueue({ id: 'done-y', kind: 'runtime', severity: 'high', title: 'y' })
  assert.ok(T.pendingTasks({ limit: 10 }).some((t) => t.id === 'done-y'))
  assert.equal(T.markDone('done-y', { verified: true, detail: 'ok' }).ok, true)
  assert.equal(T.pendingTasks({ limit: 10 }).some((t) => t.id === 'done-y'), false)
})

test('P0：注入文本带执行约定，且不含用户广播口吻', () => {
  T.enqueue({ id: 'text-z', kind: 'runtime', severity: 'high', title: 'z-title', action: 'reload' })
  const text = T.tasksText()
  assert.match(text, /text-z/)
  assert.match(text, /不需要询问用户/)
  assert.match(text, /tasks\.mjs done/)
})

test('P0：候选批量入队跳过白名单可修项与低危项', () => {
  const before = T.pendingTasks({ limit: 100 }).length
  T.enqueueCandidates([
    { id: 'auto-1', severity: 'high', autoFixable: true, fixer: 'sync-install-copy', title: 'a' },
    { id: 'low-1', severity: 'low', title: 'l' },
    { id: 'human-1', severity: 'high', needsConfirm: '需要 agent 处理', title: 'h' },
  ])
  const after = T.pendingTasks({ limit: 100 }).length
  assert.equal(after, before + 1)
  assert.ok(T.pendingTasks({ limit: 100 }).some((t) => t.id === 'human-1'))
})

test('P0：prune 清掉 7 天前的 done 记录', () => {
  const fd = join(DATA, 'tasks.jsonl')
  const rows = [JSON.stringify({ id: 'old-1', at: Date.now() - 8 * 24 * 3600000, status: 'done', kind: 'runtime' })]
  writeFileSync(fd, rows.join('\n') + '\n')
  const r = T.pruneTasks()
  assert.equal(r.after, 0)
})

test('回灌抑制：已裁决不追后，同形状告警（仅读数变化）不再入队', () => {
  assert.ok(T.enqueue({ id: 'adj-1', kind: 'hub', severity: 'medium', title: 'noZeroMargin：highSimilar=150/15' }).id)
  assert.equal(T.adjudicate('adj-1', { detail: '不追' }).ok, true)
  assert.equal(T.enqueue({ id: 'adj-1', kind: 'hub', severity: 'medium', title: 'noZeroMargin：highSimilar=151/15' }).skipped, 'adjudicated')
  assert.equal(T.pendingTasks({ limit: 100 }).some((t) => t.id === 'adj-1'), false)
})

test('回灌抑制：小数读数变化仍视为同形状（44783.5→60534.5、5369→5345.5）', () => {
  assert.ok(T.enqueue({ id: 'adj-dec', kind: 'behavior', severity: 'medium', title: '轨迹偏离基线：slowestMs 中位 44783.5 vs 5369（z=4.95，up）' }).id)
  assert.equal(T.adjudicate('adj-dec', { detail: '不追' }).ok, true)
  const r = T.enqueue({ id: 'adj-dec', kind: 'behavior', severity: 'medium', title: '轨迹偏离基线：slowestMs 中位 60534.5 vs 5345.5（z=6.96，up）' })
  assert.equal(r.skipped, 'adjudicated')
  assert.equal(T.pendingTasks({ limit: 100 }).some((t) => t.id === 'adj-dec'), false)
})

test('回灌抑制：出现新形状（新越线）时重新入队', () => {
  assert.ok(T.enqueue({ id: 'adj-2', kind: 'hub', severity: 'medium', title: 'noZeroMargin：highSimilar=150/15' }).id)
  T.adjudicate('adj-2', { detail: '不追' })
  const r = T.enqueue({ id: 'adj-2', kind: 'hub', severity: 'medium', title: 'noZeroMargin：indexBytes=16384/16384' })
  assert.ok(r.id && !r.skipped)
  assert.ok(T.pendingTasks({ limit: 100 }).some((t) => t.id === 'adj-2'))
})

test('回灌抑制：普通 done 不算裁决，同 id 仍可再次入队', () => {
  T.enqueue({ id: 'redo-1', kind: 'runtime', severity: 'high', title: 'x=1' })
  T.markDone('redo-1', { detail: 'fixed' })
  const r = T.enqueue({ id: 'redo-1', kind: 'runtime', severity: 'high', title: 'x=1' })
  assert.ok(r.id && !r.skipped)
})
