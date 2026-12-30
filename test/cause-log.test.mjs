// cause-log：新候选自动留痕（登记假设）+ 只把「自动修不了的新原因」升级成请求。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-cause-log-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = ROOT

const { planCauses, recordCauses, readCauseState } = await import('../packages/core/lib/cause-log.mjs')

const C = [
  { id: 'data-root-lost', kind: 'data-health', severity: 'high', title: '数据根整体丢失', rootCause: '家目录被清空', autoFixable: true, fixer: 'restore-home-from-mirror' },
  { id: 'profile-stale', kind: 'data-health', severity: 'low', title: '画像陈旧', rootCause: '节流未重建', autoFixable: true },
  { id: 'backtest-failed', kind: 'learning', severity: 'high', title: '回测未通过', rootCause: '规则误触发', autoFixable: false },
]

test('planCauses：区分新候选与需要模型分析的候选', () => {
  const p = planCauses({ candidates: C, seen: [] })
  assert.deepEqual(p.fresh, ['data-root-lost', 'profile-stale', 'backtest-failed'])
  // 只有 high/medium 且不可自动修的才升级成请求
  assert.deepEqual(p.requestable, ['backtest-failed'])
  assert.equal(p.needsModel, true)
})

test('planCauses：已知候选不再重复上报', () => {
  const p = planCauses({ candidates: C, seen: ['data-root-lost', 'profile-stale', 'backtest-failed'] })
  assert.deepEqual(p.fresh, [])
  assert.equal(p.needsModel, false)
})

test('recordCauses：新候选自动登记成假设，第二轮不重复', () => {
  const first = recordCauses({ candidates: C })
  assert.equal(first.recorded.length, 3)
  const lines = readFileSync(join(ROOT, 'hypotheses.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(lines.length, 3)
  assert.ok(lines.every((h) => h.source === 'inspect-auto'))
  assert.ok(lines.some((h) => /家目录被清空/.test(h.prediction)))
  const state = readCauseState()
  assert.deepEqual(state.seen.sort(), ['backtest-failed', 'data-root-lost', 'profile-stale'])
  const second = recordCauses({ candidates: C })
  assert.equal(second.recorded.length, 0)
  const after = readFileSync(join(ROOT, 'hypotheses.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
  assert.equal(after.length, 3)
})

test('recordCauses：新增候选继续留痕', () => {
  const r = recordCauses({ candidates: [...C, { id: 'new-thing', kind: 'runtime', severity: 'medium', title: '新现象', rootCause: '未知' }] })
  assert.equal(r.recorded.length, 1)
  assert.ok(readCauseState().seen.includes('new-thing'))
})
