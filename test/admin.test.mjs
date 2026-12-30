import test from 'node:test'
import assert from 'node:assert/strict'
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA = mkdtempSync(join(tmpdir(), 'si-admin-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA

const snaps = await import('../packages/core/lib/snapshots.mjs')
const undo = await import('../packages/core/lib/undo.mjs')
const { startPatch } = await import('../packages/core/lib/repair.mjs')
const { pruneBackups } = await import('../packages/core/lib/self-heal.mjs')
const { inspect } = await import('../packages/core/lib/inspect.mjs')
const { weeklyReview } = await import('../packages/core/lib/weekly-review.mjs')

test('撤销通道：快照回滚 / 解除拉黑 / 规则状态回退', () => {
  const f = join(DATA, 'x.json')
  writeFileSync(f, 'v1')
  const s = snaps.snapshot({ kind: 'data', files: [f] })
  writeFileSync(f, 'v2')
  const r = undo.undoSnapshot(s.id)
  assert.equal(r.ok, true)
  assert.equal(readFileSync(f, 'utf8'), 'v1')
  writeFileSync(join(DATA, 'repair-blacklist.json'), JSON.stringify({ ids: ['cand-a'] }))
  assert.equal(undo.unblacklist('cand-a').ok, true)
  assert.equal(undo.unblacklist('cand-a').ok, false)
  writeFileSync(join(DATA, 'rule-candidates.jsonl'), JSON.stringify({ id: 'r1', status: 'pending' }) + '\n')
  assert.equal(undo.restoreRule('r1', 'approved').ok, true)
  assert.equal(JSON.parse(readFileSync(join(DATA, 'rule-candidates.jsonl'), 'utf8').trim()).status, 'approved')
})

test('门限单源禁改：repair 拒绝对 severity/benchmark/criteria-dsl 的补丁', () => {
  const f = join(DATA, 'severity.mjs')
  writeFileSync(f, 'export const a = 1\n')
  const r = startPatch({ file: f, content: 'export const a = 2\n', checks: ['chk-x'] })
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'forbidden-target')
})

test('备份裁剪：只保留最近 20 份', () => {
  const b = join(DATA, 'backups')
  mkdirSync(b, { recursive: true })
  for (let i = 0; i < 25; i++) mkdirSync(join(b, `2026-01-${String(i).padStart(2, '0')}`), { recursive: true })
  pruneBackups(20)
  assert.equal(readdirSync(b).length, 20)
})

test('巡检单实例锁：已有锁时跳过本轮', () => {
  mkdirSync(DATA, { recursive: true })
  const fd = openSync(join(DATA, 'inspect.lock'), 'wx')
  closeSync(fd)
  const r = inspect({ autoRepair: false, request: false })
  assert.equal(r.skipped, 'locked')
  rmSync(join(DATA, 'inspect.lock'), { force: true })
})

test('周复核：按台账算三条判据与退役建议', () => {
  const at = new Date().toISOString()
  writeFileSync(join(DATA, 'actions.jsonl'), [
    JSON.stringify({ at, id: 'c1', kind: 'data-health', status: 'fixed' }),
    JSON.stringify({ at, id: 'c2', kind: 'runtime', status: 'failed-rolled-back' }),
    JSON.stringify({ at, id: 'c3', kind: 'strategy', status: 'fixed' }),
  ].join('\n') + '\n')
  writeFileSync(join(DATA, 'checks.jsonl'), JSON.stringify({ id: 'chk-1', at, note: 'c1', lastOk: true }) + '\n')
  writeFileSync(join(DATA, 'evaluations.jsonl'), JSON.stringify({ id: 'e1', at, status: 'met' }) + '\n')
  const r = weeklyReview()
  assert.equal(r.criteria1.fixed, 2)
  assert.equal(r.criteria1.passingChecks, 1)
  assert.equal(r.criteria1.met, true)
  assert.equal(r.criteria2.met, 1)
  assert.equal(r.criteria3.count, 2)
  assert.equal(typeof r.retire.suggested, 'boolean')
})
