import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

test('外部事实监控：默认空配置不联网；同 URL 内容变化可检出', async () => {
  const { checkExternal } = await import('../packages/core/lib/external.mjs')
  const empty = await checkExternal({ fetchImpl: async () => { throw new Error('must not fetch') }, targets: [] })
  assert.equal(empty.note, 'no-targets')
  let body = 'v1'
  const fake = async () => ({ ok: true, text: async () => body })
  const a = await checkExternal({ fetchImpl: fake, targets: [{ id: 'doc', url: 'https://example.com/x' }] })
  assert.equal(a.note, 'no-change')
  body = 'v2'
  const b = await checkExternal({ fetchImpl: fake, targets: [{ id: 'doc', url: 'https://example.com/x' }] })
  assert.equal(b.note, 'changes-detected')
  assert.ok(b.changes.some((c) => c.id === 'doc' && c.changed))
})

test('运行时域：内存指纹落后磁盘时巡检写热重载请求', async () => {
  writeFileSync(join(DATA, 'apply-marker.json'), JSON.stringify({ at: new Date().toISOString(), version: 'reload-probe-1', fingerprint: 'aaaa1111', loaded: 'aaaa1111' }))
  const { inspect } = await import('../packages/core/lib/inspect.mjs')
  const r = inspect({ autoRepair: false, request: false })
  assert.equal(r.reloadRequested, true)
  assert.equal(typeof r.reload.from, 'string')
  const rq = JSON.parse(readFileSync(join(DATA, 'reload-request.json'), 'utf8'))
  assert.equal(rq.action.includes('enabled=false'), true)
})

test('轨迹延迟分布：p50/p95/max 数字齐全', async () => {
  const { traceStats, onTraceEvent } = await import('../packages/core/lib/trace.mjs')
  const s = { id: 'lat' }
  onTraceEvent(s, { type: 'tool/call', data: { name: 'pwsh' } })
  onTraceEvent(s, { type: 'tool/result', data: {} })
  onTraceEvent(s, { type: 'turn/end' })
  const t = traceStats(10)
  assert.equal(typeof t.p50Ms, 'number')
  assert.equal(typeof t.p95Ms, 'number')
  assert.equal(typeof t.maxMs, 'number')
})

test('未预设类别：轨迹分布偏离基线被检出（不依赖手写候选清单）', async () => {
  const { detectAnomalies } = await import('../packages/core/lib/anomaly.mjs')
  const base = Array.from({ length: 60 }, () => ({ steps: 8, retries: 1, failedCalls: 0, slowestMs: 500 }))
  const rows = [...base, { steps: 40, retries: 20, failedCalls: 5, slowestMs: 9000 }, { steps: 42, retries: 22, failedCalls: 6, slowestMs: 9500 }]
  const r = detectAnomalies({ rows, recent: 2, zThreshold: 3 })
  assert.equal(r.ok, true)
  assert.ok(r.deviations.length >= 1)
  assert.ok(r.deviations.some((d) => d.metric === 'steps'))
})

test('审计回归：轨迹统计偏离只进报告，不再自动派成 agent 待办', async () => {
  const { inspect } = await import('../packages/core/lib/inspect.mjs')
  const rows = []
  for (let i = 0; i < 35; i++) rows.push({ at: new Date(Date.now() - (45 - i) * 60000).toISOString(), sessionId: 's' + i, steps: 5, tools: ['read'], retries: 0, failedCalls: 0, slowestMs: 500, turnMs: 1000 })
  for (let i = 0; i < 10; i++) rows.push({ at: new Date(Date.now() - (10 - i) * 60000).toISOString(), sessionId: 'r' + i, steps: 45, tools: Array(45).fill('pwsh'), retries: 40, failedCalls: 0, slowestMs: 70000, turnMs: 100000 })
  writeFileSync(join(DATA, 'traces.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const r = inspect({ autoRepair: false, request: false })
  assert.ok((r.anomalies ?? []).some((d) => d.metric === 'steps'))
  const tasks = existsSync(join(DATA, 'tasks.jsonl'))
    ? readFileSync(join(DATA, 'tasks.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : []
  assert.equal(tasks.some((t) => /^anomaly(-task)?:/.test(String(t.id))), false)
})
