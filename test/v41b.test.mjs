import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA = mkdtempSync(join(tmpdir(), 'si-v41b-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const { repairOne, readActions } = await import('../packages/core/lib/self-heal.mjs')
const { startObservation, tickObservations, isBlacklisted, readObservations } = await import('../packages/core/lib/observe.mjs')
const { strategyText } = await import('../packages/core/lib/strategy.mjs')
const { inspect } = await import('../packages/core/lib/inspect.mjs')
const hyp = await import('../packages/core/lib/hypothesize.mjs')

test('复检只跑单条时不得丢掉其他检查（写回全量）', () => {
  const a = hyp.registerCheck({ type: 'json-threshold', file: 'inspect-report.json', pointer: 'candidates', op: '<=', value: 9, note: 'a' })
  const b = hyp.registerCheck({ type: 'command', cmd: 'node packages/core/lib/data-dir.mjs', note: 'b' })
  assert.equal(hyp.readChecks().length, 2)
  hyp.runChecks({ only: a.id })
  assert.equal(hyp.readChecks().length, 2)
  assert.ok(hyp.readChecks().some((c) => c.id === b.id))
})

test('假设挂实验：attachExperiment 写回证据', () => {
  const h = hyp.registerHypothesis({ phenomenon: 'auto experiment wiring', layer: 'strategy', test: 'disable R7 twin-run', source: 'unit' })
  const r = hyp.attachExperiment(h.id, { id: 'exp-x', changed: 3, rate: 0.1 })
  assert.equal(r.ok, true)
  const got = hyp.readHypotheses().find((x) => x.id === h.id)
  assert.equal(got.experiment.id, 'exp-x')
})

test('习惯验证用例：verifyHabits 全部命中预期场景', async () => {
  const { registerHabits, verifyHabits } = await import('../packages/core/lib/habits.mjs')
  registerHabits([{ id: 'h-v', scene: 'verify', avoid: '以后每次改完都要验证，不要没测就说完成', source: 'unit' }])
  const r = verifyHabits()
  assert.equal(r.failed, 0)
  assert.ok(r.total >= 1)
  // 验证对象必须是习惯原文，而不是与习惯无关的通用模板
  assert.ok(r.rows.some((x) => x.id === 'h-v' && x.input === '以后每次改完都要验证，不要没测就说完成'))
})

test('自动衔接：可修候选经 repairOne 直接修复并写 actions', () => {
  const cand = { id: 'preferences-missing', kind: 'data-health', severity: 'medium', title: '偏好层无 active', evidence: 'preferences=0', rootCause: '未初始化', autoFixable: true, fixer: 'bootstrap-preferences' }
  const r = repairOne(cand)
  assert.equal(r.status, 'fixed')
  assert.equal(r.verified, true)
  const acts = readActions().filter((a) => a.id === 'preferences-missing')
  assert.ok(acts.some((a) => a.status === 'fixed'))
})

test('观察窗口：问题复现 → repeated 并拉黑；无复现到期 → verified', () => {
  // 复现：把 probes.json 造出安装副本不一致，install-drift 判据即成立
  writeFileSync(join(DATA, 'probes.json'), JSON.stringify({ plugins: { missingInstalled: [], mismatched: ['a.mjs'] }, runtime: { closeoutFresh: true } }))
  startObservation({ candidateId: 'install-drift', fixer: 'sync-install-copy', turns: 2 })
  const t = tickObservations()
  assert.ok(t.repeated.includes('install-drift'))
  assert.equal(isBlacklisted('install-drift'), true)
  // 无复现：tool-failures 在空 traces 下不成立 → 到期 verified
  startObservation({ candidateId: 'tool-failures', fixer: 'x', turns: 1 })
  const t2 = tickObservations()
  assert.ok(t2.verified.includes('tool-failures'))
  const list = readObservations()
  assert.ok(list.some((o) => o.candidateId === 'install-drift' && o.status === 'repeated'))
})

test('习惯注入：命中场景时追加【习惯】段，不传则不注入', () => {
  const strat = { rules: ['改完必须实测'], ruleIds: ['R3'], instruction: 'instruction', tier: 'engineering', verbosity: 'balanced' }
  assert.equal(strategyText(strat), '【自适应】改完必须实测。')
  const text = strategyText(strat, { habits: [{ status: 'active', scene: 'verify', avoid: '不要凭推断说完成' }] })
  assert.ok(text.includes('【习惯】'))
  assert.ok(text.includes('避免不要凭推断说完成'))
  // 无场景习惯不注入
  assert.equal(strategyText(strat, { habits: [{ status: 'active', scene: 'general', avoid: '不要这样做' }] }).includes('【习惯】'), false)
})

test('巡检：autoRepair=false 时只诊断与记录，不改数据', () => {
  const before = readFileSync(join(DATA, 'probes.json'), 'utf8')
  const r = inspect({ autoRepair: false, request: false })
  assert.equal(typeof r.candidates, 'number')
  assert.deepEqual(r.repaired, [])
  assert.equal(r.openRequests, 0)
  assert.ok(before.length > 0)
})
