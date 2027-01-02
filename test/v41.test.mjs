import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// v4.1 模块级测试：全部隔离到临时 data dir（data-dir.mjs 在 import 时读 env）。
const DATA = mkdtempSync(join(tmpdir(), 'si-v41-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const snaps = await import('../packages/core/lib/snapshots.mjs')
const { onTraceEvent, traceStats } = await import('../packages/core/lib/trace.mjs')
const hyp = await import('../packages/core/lib/hypothesize.mjs')
const { diagnose, gatherContext, reproCheck } = await import('../packages/core/lib/diagnose.mjs')
const { startPatch, verifyPendingRestart } = await import('../packages/core/lib/repair.mjs')
const { syncHabits, readHabits, habitCase } = await import('../packages/core/lib/habits.mjs')
const { registerEvaluation, verifyEvaluation, evaluateDue, selectVariant } = await import('../packages/core/lib/evaluate.mjs')

test('A：快照与回滚恢复文件内容，原本不存在的文件被删掉', () => {
  const f = join(DATA, 'a.json')
  const ghost = join(DATA, 'ghost.txt')
  writeFileSync(f, '{"x":1}')
  const s = snaps.snapshot({ kind: 'data', files: [f, ghost], label: 'unit' })
  writeFileSync(f, '{"x":2}')
  writeFileSync(ghost, 'created-later')
  const r = snaps.restore(s.id)
  assert.equal(r.ok, true)
  assert.equal(readFileSync(f, 'utf8'), '{"x":1}')
  assert.equal(existsSync(ghost), false)
  assert.ok(snaps.listSnapshots().some((x) => x.id === s.id))
})

test('A：崩溃自愈——上个进程无 clean 且有待重启补丁时自动回滚', () => {
  const target = join(DATA, 'code.mjs')
  writeFileSync(target, 'export const v = 1\n')
  const s = snaps.snapshot({ kind: 'code', files: [target], label: 'crash' })
  writeFileSync(target, 'export const v = 2\n')
  snaps.writePendingRestart({ patchId: 'p-crash', snapshotId: s.id, file: target })
  snaps.markBoot(222)
  const r = snaps.crashRecover()
  assert.equal(r.crashed, true)
  assert.equal(r.recovered, true)
  assert.equal(readFileSync(target, 'utf8'), 'export const v = 1\n')
  assert.equal(snaps.readPendingRestart(), null)
})

test('A2：同一进程内热重载（pid 相同）不按崩溃回滚待生效补丁', () => {
  const target = join(DATA, 'code-hot.mjs')
  writeFileSync(target, 'export const v = 1\n')
  const s = snaps.snapshot({ kind: 'code', files: [target], label: 'hot-reload' })
  writeFileSync(target, 'export const v = 2\n')
  snaps.writePendingRestart({ patchId: 'p-hot', snapshotId: s.id, file: target })
  snaps.markBoot(process.pid)
  const r = snaps.crashRecover()
  assert.equal(r.crashed, false)
  assert.equal(readFileSync(target, 'utf8'), 'export const v = 2\n')
  assert.ok(snaps.readPendingRestart())
  snaps.clearPendingRestart()
})

test('B：轨迹记录工具序列、重试与失败', () => {
  const session = { id: 's-trace' }
  onTraceEvent(session, { type: 'tool/call', data: { name: 'pwsh' } })
  onTraceEvent(session, { type: 'tool/result', data: {} })
  onTraceEvent(session, { type: 'tool/call', data: { name: 'pwsh' } })
  onTraceEvent(session, { type: 'tool/result', data: { error: 'boom' } })
  const rec = onTraceEvent(session, { type: 'turn/end' })
  assert.equal(rec.steps, 2)
  assert.equal(rec.retries, 1)
  assert.equal(rec.failedCalls, 1)
  assert.equal(typeof rec.slowestMs, 'number')
  const st = traceStats(5)
  assert.equal(st.turns, 1)
  assert.equal(st.retries, 1)
})

test('C：简报长度受限、请求登记与可复跑检查', () => {
  const brief = hyp.buildBrief({ probes: { runtime: { fingerprintMatch: true, closeoutFresh: true }, behavior: { signals: 29, toolFailureRate: 0.01, repeatRequests: 0, switchTopics: 0, openCorrections: 0 }, plugins: { missingInstalled: [], mismatched: [] }, memory: { memoryFiles: 200, noteFiles: 300, memoryDirExists: true } }, traceStats: { turns: 3, calls: 40, failureRate: 0.02, retries: 1, slowestMs: 900, avgSteps: 13.3 }, candidates: [{ id: 'dirty-signals', severity: 'medium', title: '脏信号' }], corrections: [{ seq: 1, snippet: '不要空格' }] })
  assert.ok(brief.length <= 2000)
  const req = hyp.requestHypothesis({ brief, reason: 'test' })
  assert.ok(hyp.openRequests().some((r) => r.id === req.id))
  const closed = hyp.closeRequest(req.id)
  assert.equal(closed.ok, true)
  assert.equal(hyp.openRequests().length, 0)
  const chk = hyp.registerCheck({ type: 'command', cmd: 'node packages/core/lib/data-dir.mjs', note: '模块可加载' })
  const run = hyp.runChecks({ only: chk.id })
  assert.equal(run.total, 1)
  assert.equal(run.passed, 1)
})

test('D：诊断输出结构化字段与可执行复现；无判据进 needs-more-evidence', () => {
  const ctx = gatherContext()
  const cand = { id: 'install-drift', kind: 'runtime', title: '安装副本漂移', evidence: 'mismatched=1', rootCause: '同步未完成', autoFixable: true, fixer: 'sync-install-copy' }
  const d = diagnose(cand, ctx)
  assert.equal(d.layer, 'runtime')
  assert.equal(d.status, 'diagnosed')
  assert.ok(Array.isArray(d.hypotheses) && d.hypotheses.length >= 2)
  assert.ok(d.repro.command.includes('--repro install-drift'))
  assert.equal(typeof d.confidence, 'number')
  assert.equal(typeof d.predictedFix, 'string')
  assert.ok(d.evidence.every((e) => String(e.detail).length <= 200))
  const r = reproCheck('install-drift')
  assert.equal(r.present, false)
  assert.equal(r.reproducible, false)
  const unknown = diagnose({ id: 'mystery-issue', kind: 'behavior', title: '未知' }, ctx)
  assert.equal(unknown.status, 'needs-more-evidence')
  assert.equal(unknown.repro, null)
  assert.equal(reproCheck('mystery-issue').reason, 'no-predicate')
})

test('E：修补准入——无检查拒绝、语法失败拒绝、成功写生产并待重启、启动自检失败回滚', () => {
  const target = join(DATA, 'mod.mjs')
  writeFileSync(target, 'export const a = 1\n')
  const noCheck = startPatch({ file: target, content: 'export const a = 2\n', checks: [] })
  assert.equal(noCheck.ok, false)
  assert.equal(noCheck.stage, 'no-check')
  const badSyntax = startPatch({ file: target, content: 'export const a = (\n', checks: ['chk-x'] })
  assert.equal(badSyntax.ok, false)
  assert.equal(badSyntax.stage, 'shadow-syntax')
  const good = startPatch({ file: target, content: 'export const a = 3\n', checks: ['chk-x'] })
  assert.equal(good.ok, true)
  assert.equal(good.stage, 'written-pending-restart')
  assert.equal(readFileSync(target, 'utf8'), 'export const a = 3\n')
  const pending = snaps.readPendingRestart()
  assert.equal(pending.patchId, good.id)
  // 启动自检：语法通过、无检查 → 确认并清待重启
  const ok = verifyPendingRestart()
  assert.equal(ok.verified, true)
  assert.equal(snaps.readPendingRestart(), null)
  // 失败路径：写入损坏文件后自检 → 回滚到快照
  writeFileSync(target, 'export const a = 4\n')
  const snap = snaps.snapshot({ kind: 'code', files: [target] })
  writeFileSync(target, 'export const a = (\n')
  snaps.writePendingRestart({ patchId: 'p-bad', snapshotId: snap.id, file: target, checks: [] })
  const bad = verifyPendingRestart()
  assert.equal(bad.verified, false)
  assert.equal(bad.rolledBack, true)
  assert.equal(readFileSync(target, 'utf8'), 'export const a = 4\n')
})

test('F：习惯提取（否定句与纠正）带验证用例、同文案幂等', () => {
  const fresh = syncHabits({ texts: ['以后不要分阶段，一次做完'], corrections: [{ snippet: '回答要结论先行，不要太长' }] })
  assert.ok(fresh.length >= 1)
  const scenes = fresh.map((h) => h.scene)
  assert.ok(scenes.includes('pace') || scenes.includes('style'))
  const h = readHabits()[0]
  assert.ok(h.case && h.case.input && h.case.expectScene)
  const again = syncHabits({ texts: ['以后不要分阶段，一次做完'], corrections: [] })
  assert.equal(again.length, 0)
})

test('G：前瞻评估登记后锁定，篡改可检出；未来样本结算 met/missed', () => {
  const rec = registerEvaluation({ change: 'R7 收紧', metrics: [{ metric: 'toolFailureRate', op: '<=', value: 0.1 }], horizonTurns: 5 })
  assert.equal(verifyEvaluation(rec.id).ok, true)
  // 手工篡改指标 → 检出
  const file = join(DATA, 'evaluations.jsonl')
  const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const i = rows.findIndex((r) => r.id === rec.id)
  rows[i].metrics[0].value = 0.9
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  assert.equal(verifyEvaluation(rec.id).ok, false)
  assert.equal(verifyEvaluation(rec.id).reason, 'tampered')
  // 未来 5 条信号，工具失败率 0/5 → 对 <=0.1 满足
  const at = new Date(Date.now() + 1000).toISOString()
  const signals = Array.from({ length: 5 }, (_, k) => ({ at, sessionId: 's-eval', userChars: 10, tools: ['pwsh'], toolFailures: 0 }))
  const due = evaluateDue({ signals })
  const r = due.results.find((x) => x.id === rec.id)
  assert.equal(r.status, 'met')
  // 结算必须写回台账：否则 weekly-review 的 criteria2 永远读到 met=0（判据2在台账层面永不可判定）。
  const settled = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').find((l) => l.includes(rec.id)))
  assert.equal(settled.status, 'met')
  assert.ok(settled.evaluatedAt)
  assert.deepEqual(settled.actual, { toolFailureRate: 0 })
  assert.equal(due.persisted.written, 1)
  // 幂等：已结算记录不再参与，不重复写
  const rerun = evaluateDue({ signals })
  assert.equal(rerun.total, 0)
  assert.equal(rerun.persisted.written, 0)
  // 写回只改 status/evaluatedAt/actual，不动 hash 锁定的 change/metrics/horizonTurns → 篡改仍被检出
  assert.equal(verifyEvaluation(rec.id).reason, 'tampered')
})

test('G：A/B 分流对同一会话稳定', () => {
  const a = selectVariant('session-abc')
  const b = selectVariant('session-abc')
  assert.equal(a, b)
  assert.ok(['A', 'B'].includes(a))
})
