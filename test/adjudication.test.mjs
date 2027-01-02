import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA = mkdtempSync(join(tmpdir(), 'si-adj-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const { adjudicateHabit, isDurableDirective, readAdjudications, ADJUDICATION_VERSION } = await import('../packages/core/lib/adjudication.mjs')
const { syncHabits, registerHabits, readHabits, activeHabits, verifyHabits } = await import('../packages/core/lib/habits.mjs')
const { bootstrapPreferences, syncFromCorrections, readPreferences, activePreferences } = await import('../packages/core/lib/preferences.mjs')

test('裁定 H1/H2（纯函数）：非指令拒绝，普通单次候选，持久措辞或复现批准', () => {
  assert.equal(adjudicateHabit({ directive: false, scene: 'style' }).verdict, 'reject')
  const c = adjudicateHabit({ directive: true, scene: 'style', durable: false, priorCandidates: 0 })
  assert.equal(c.verdict, 'candidate')
  assert.equal(c.version, ADJUDICATION_VERSION)
  assert.equal(adjudicateHabit({ directive: true, scene: 'style', durable: true }).verdict, 'approve')
  assert.equal(adjudicateHabit({ directive: true, scene: 'style', durable: false, priorCandidates: 1 }).verdict, 'approve')
  assert.equal(isDurableDirective('以后不要分阶段'), true)
  assert.equal(isDurableDirective('回答要结论先行，不要太长'), false)
})

test('习惯裁定：普通反馈先当 candidate 不注入，第二次复现升级；持久指令直接生效；问句拒绝', () => {
  const first = syncHabits({ texts: ['回答要结论先行，不要太长'], corrections: [] })
  assert.equal(first.length, 1)
  assert.equal(first[0].status, 'candidate')
  assert.equal(activeHabits().length, 0)
  // candidate 不入注入
  assert.equal(first[0].adjudication.reason, 'single-nondurable-feedback')

  const second = syncHabits({ texts: ['回答要结论先行，不要太长'], corrections: [] })
  assert.equal(second.length, 1)
  assert.equal(second[0].status, 'active')
  assert.equal(second[0].adjudication.reason, 'recurring-feedback')
  assert.equal(activeHabits().length, 1)
  assert.ok(activeHabits()[0].expiresAt)

  // 持久措辞：一次即生效
  const durable = syncHabits({ texts: ['以后不要分阶段，一次做完'], corrections: [] })
  assert.equal(durable.length, 1)
  assert.equal(durable[0].status, 'active')
  assert.equal(durable[0].adjudication.reason, 'explicit-durable-directive')

  // 非指令词即使直接塞进 registerHabits 也被拒绝
  const bad = registerHabits([{ id: 'h-bad', scene: 'style', avoid: '这个排版为什么还是有问题' }])
  assert.equal(bad[0].status, 'rejected')
  assert.equal(activeHabits().some((h) => h.id === 'h-bad'), false)

  // 验证用例只看 active，且原文命中
  const v = verifyHabits()
  assert.equal(v.failed, 0)
  assert.equal(v.total, 2)

  // 裁定 append-only 台账有记录
  const adj = readAdjudications()
  assert.ok(adj.some((a) => a.kind === 'habit' && a.verdict === 'candidate'))
  assert.ok(adj.some((a) => a.kind === 'habit' && a.verdict === 'approve'))
  const raw = readFileSync(join(DATA, 'adjudications.jsonl'), 'utf8')
  assert.ok(raw.includes('H2-durable-or-repeat'))
})

test('偏好层：自动抽取只进 candidate，静态人工维护的 active 不被降级', () => {
  const before = bootstrapPreferences({ corrections: [] })
  const activeStatic = activePreferences(before).length
  assert.ok(activeStatic >= 8) // STATIC_PREFERENCES 人工维护项保持 active
  const rows = syncFromCorrections(readPreferences(), [{ seq: 77, snippet: '我说的是这个对象，你搞错了', status: 'open' }])
  const auto = rows.find((r) => r.topic === 'object-first')
  assert.ok(auto)
  assert.equal(auto.status, 'candidate')
  assert.equal(activePreferences(rows).some((r) => r.topic === 'object-first'), false)
  assert.equal(activePreferences(rows).length, activeStatic)
})
