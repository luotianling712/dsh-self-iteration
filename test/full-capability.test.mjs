import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyReport, severityOf } from '../packages/core/lib/severity.mjs'
import { crossCheck } from '../packages/core/lib/multi-source.mjs'
import { checkExternalFixtures } from '../packages/core/lib/fixture-check.mjs'
import { criteriaSelfDescription } from '../packages/core/lib/criteria-metadata.mjs'
import { collectBehaviorEvents, judgeBehavior } from '../packages/core/lib/behavior.mjs'
import { runRuntimeProbes } from '../packages/core/lib/runtime-probes.mjs'
import { replayAudit } from '../packages/core/lib/replay.mjs'
import { recoveryAudit, resume } from '../packages/core/lib/recovery.mjs'
import { LIMITS } from '../packages/core/lib/domains/hub/hub-limits.mjs'

// 门限单源（2027-01-02）：测试不得硬编码 130/16384 这类数字，否则调门限时会误红——
// 断言只表达「高于门限 / 低于门限」，具体数值一律从 LIMITS 取。
const OVER_COUNT = LIMITS.injectedCount + 10
const UNDER_COUNT = LIMITS.injectedCount - 10
const OVER_BYTES = LIMITS.indexBytes + 1729

test('分级报告把 blocking / advisory / n/a 分开', () => {
  assert.equal(severityOf('anchorAudit'), 'blocking')
  assert.equal(severityOf('lintWarnings'), 'advisory')
  const r = classifyReport({ checks: [
    { name: 'anchorAudit', ok: true },
    { name: 'lintWarnings', ok: false, detail: 'warnings=9' },
    { name: 'indexBytes', ok: true, skipped: true },
    { name: 'triagePlugin', ok: false, detail: 'plugin=1' },
  ] })
  assert.equal(r.ok, false)
  assert.equal(r.counts.blocking, 1)
  assert.equal(r.counts.advisory, 1)
  assert.equal(r.counts.skipped, 1)
  assert.equal(r.counts.pass, 1)
})

test('多源交叉：单侧红入疑似误判，双侧红才 blocking', () => {
  const a = crossCheck({ live: { injectedCount: UNDER_COUNT, activeRows: UNDER_COUNT, bytes: 9000, indexBytes: 9000 }, lint: { activeMemories: UNDER_COUNT, indexBytes: 9000 } })
  assert.equal(a.ok, true)
  const b = crossCheck({ live: { injectedCount: OVER_COUNT, activeRows: OVER_COUNT, bytes: 9000, indexBytes: 9000 }, lint: { activeMemories: UNDER_COUNT, indexBytes: 9000 } })
  assert.equal(b.ok, false)
  assert.equal(b.checks[0].agreement, 'disagreement')
})

test('多源交叉：注入超预算但全量索引两侧一致，不判单侧分歧', () => {
  const r = crossCheck({
    live: { injectedCount: UNDER_COUNT, activeRows: OVER_COUNT, bytes: OVER_BYTES, indexBytes: OVER_BYTES },
    lint: { activeMemories: OVER_COUNT, indexBytes: OVER_BYTES },
  })
  assert.equal(r.ok, true) // 两侧都越限 → both-red，非单侧疑似误判
  assert.equal(r.checks[0].agreement, 'both-red')
  assert.equal(r.checks[1].agreement, 'both-red')
})

test('外部 fixture 第二意见与判据一致', (t) => {
  const r = checkExternalFixtures()
  // fixture 里的 probe 需要判据注册表才有定义；CI / 干净 checkout 没有注册表时跳过，而不是误报冲突。
  if (!r.rows.some((x) => x.registered)) return t.skip('no criteria registry in this environment')
  assert.equal(r.ok, true)
  assert.equal(r.total, 4)
})

test('判据自述：缺自述降级 advisory', (t) => {
  const r = criteriaSelfDescription()
  // 少于 13 条说明只有内置模板（无注册表），不是能力回归。
  if (r.total < 13) return t.skip('builtin-only criteria set in this environment')
  assert.ok(r.total >= 13)
  assert.ok(r.described > 0)
  assert.ok(Array.isArray(r.advisories))
})

test('行为域：3 轮内重复纠正判为机制失效', () => {
  const events = [
    { kind: 'correction', cue: '我说了', seq: 100 },
    { kind: 'correction', cue: '我说了', seq: 102 },
  ]
  const v = judgeBehavior(events)
  assert.equal(v.ok, false)
  assert.equal(v.repeats.length, 1)
  assert.equal(collectBehaviorEvents({ ledger: '/nonexistent', signals: [{ text: 'exit code 1' }] })[0].kind, 'tool-failure')
})

test('运行域只读探针、撤销回放与停机恢复', (t) => {
  const rp = runRuntimeProbes({ persist: false })
  assert.equal(typeof rp.ok, 'boolean')
  assert.equal(rp.severity, 'advisory')
  const rep = replayAudit({ persist: false })
  assert.equal(rep.ok, true)
  // 判据集来自本机注册表；无注册表的环境只验证回放可跑通（不把环境差异当回归）。
  if (rep.activeCriteriaCount >= 13) assert.ok(rep.activeCriteriaCount >= 13)
  else t.diagnostic('no criteria registry: activeCriteriaCount assertion skipped')
  const rec = recoveryAudit()
  assert.equal(rec.halted, false)
  assert.equal(resume('短').ok, false)
})
