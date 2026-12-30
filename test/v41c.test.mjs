import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA = mkdtempSync(join(tmpdir(), 'si-v41c-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const { apply, statusText } = await import('../packages/host/index.js')
const { differenceExperiment } = await import('../packages/core/lib/experiment.mjs')
const { collectProbes } = await import('../packages/core/lib/probes.mjs')

writeFileSync(join(DATA, 'profile.json'), JSON.stringify({ turns: 20, correctionHotspots: {}, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: true }))

test('文案分离：blocking=0 时不再说「机检未通过」', () => {
  apply({ on: () => {} }, { dataDir: DATA, inspect: false })
  writeFileSync(join(DATA, 'closeout.jsonl'), JSON.stringify({ at: Date.now(), proactiveExit: 0, failed: true, severity: { pass: 33, blocking: 0, advisory: 5 } }) + '\n')
  const text = statusText(true)
  assert.match(text, /词面自检未通过/)
  assert.doesNotMatch(text, /机检未通过/)
})
test('文案分离：blocking>0 时仍报机检未通过并带数字', () => {
  writeFileSync(join(DATA, 'closeout.jsonl'), JSON.stringify({ at: Date.now(), proactiveExit: 1, failed: true, severity: { pass: 30, blocking: 2, advisory: 0 } }) + '\n')
  const text = statusText(true)
  assert.match(text, /机检未通过（blocking 2/)
})

test('实验式诊断：禁用一条规则后同语料输出出现差异', () => {
  const rec = differenceExperiment({ texts: ['继续', '你好', '把那个弄一下'], disable: ['R2'], label: 'unit' })
  assert.equal(rec.corpus, 3)
  assert.ok(rec.changed >= 1, 'expected at least one diff when R2 disabled')
  assert.equal(typeof rec.rate, 'number')
  assert.ok(Array.isArray(rec.samples))
})

test('空闲期 closeout 不判 stale（无近期有效信号时宽限）', () => {
  const old = Date.now() - 20 * 60 * 1000
  writeFileSync(join(DATA, 'closeout.jsonl'), JSON.stringify({ at: old, proactiveExit: 0, failed: false, severity: { blocking: 0 } }) + '\n')
  const p = collectProbes()
  assert.equal(p.runtime.closeoutFresh, true)
  assert.equal(typeof p.runtime.memMB, 'number')
  assert.equal(typeof p.runtime.activeResources, 'number')
})
