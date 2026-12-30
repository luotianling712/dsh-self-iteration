import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_SELF_ITERATION_DATA_DIR = mkdtempSync(join(tmpdir(), 'si-heal-'))
process.env.DSH_SELF_ITERATION_INSTALL_ROOT = mkdtempSync(join(tmpdir(), 'si-heal-inst-'))
// install-drift 用「安装根 vs 源」比对；测试把安装根指向源根，避免空安装根把 63 个文件当缺失而触发一次
// 无意义的全量自我修复（2026-12-30 CI 的 failed-rolled-back 就是它）。
const hub = await import('../packages/core/lib/hub-metrics.mjs')
process.env.DSH_SELF_ITERATION_INSTALL_ROOT = hub.REPO_ROOT
const { runSelfHealing, discover, readActions, readReflections } = await import('../packages/core/lib/self-heal.mjs')
const { collectProbes, readProbes } = await import('../packages/core/lib/probes.mjs')
const { readProfile } = await import('../packages/core/lib/profile.mjs')
const { readSignals } = await import('../packages/core/lib/signals.mjs')
const { readPreferences } = await import('../packages/core/lib/preferences.mjs')
const { readEffectReport } = await import('../packages/core/lib/effects.mjs')
const { readBacktestReport } = await import('../packages/core/lib/backtest.mjs')
const { archiveVersion, adoptBest, readArchive, rollbackTo } = await import('../packages/core/lib/benchmark.mjs')

test('基准档案：候选按分数择优，旧版本可回退', () => {
  const r1 = archiveVersion({ label: 'v1', change: 'baseline', score: { value: 60 } })
  assert.equal(r1.version, 1)
  assert.equal(adoptBest().adopted, 1)
  archiveVersion({ label: 'v2', change: 'better', score: { value: 80 } })
  assert.equal(adoptBest().adopted, 2)
  archiveVersion({ label: 'v3', change: 'worse', score: { value: 70 } })
  const r = adoptBest()
  assert.equal(r.adopted, 2)
  assert.equal(r.changed, false)
  const rb = rollbackTo(1)
  assert.equal(rb.ok, true)
  const rows = readArchive()
  assert.equal(rows.find((x) => x.version === 1).status, 'adopted')
  assert.equal(rows.find((x) => x.version === 2).status, 'superseded')
})

test('自愈：发现脏信号/缺画像/缺偏好并修复、验证、写台账', () => {
  const dir = process.env.DSH_SELF_ITERATION_DATA_DIR
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'signals.jsonl'), [
    JSON.stringify({ at: '2026-12-30T08:00:00.000Z', sessionId: 'unknown', task: 'qa', userChars: 0, assistantChars: 0, tools: [] }),
    JSON.stringify({ at: '2026-12-30T08:01:00.000Z', sessionId: 's-1', task: 'qa', instructionKind: 'question', userChars: 10, assistantChars: 100, tools: ['pwsh'], toolFailures: 0, followUp: false, durationMs: 1000 }),
  ].join('\n') + '\n', 'utf8')
  const res = runSelfHealing()
  assert.equal(res.failed, 0, JSON.stringify(res.actions.map((a) => a.id + ':' + a.status + ':' + String(a.error ?? '').slice(0, 80))))
  assert.ok(res.fixed >= 4, 'fixed=' + res.fixed + ' actions=' + JSON.stringify(res.actions.map((a) => a.id + ':' + a.status)))
  assert.equal(readSignals(50).length, 1)
  assert.ok(readSignals(50).every((s) => s.sessionId === 's-1'))
  assert.equal(readProfile()?.turns, 1)
  assert.ok(readPreferences().some((p) => p.status === 'active'))
  assert.ok(readEffectReport())
  assert.equal(readBacktestReport()?.ok, true)
  assert.ok(readActions().length > 0)
  assert.ok(existsSync(join(dir, 'actions.jsonl')))
  assert.ok(existsSync(join(dir, 'backups')))
  assert.ok(existsSync(join(dir, 'archive.jsonl')))
})

test('自愈：修复后验证失败自动回滚并写反思', () => {
  const dir = process.env.DSH_SELF_ITERATION_DATA_DIR
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ turns: 0 }), 'utf8')
  const before = readFileSync(join(dir, 'profile.json'), 'utf8')
  const res = runSelfHealing({
    fixers: {
      'rebuild-profile': {
        files: ['profile.json'],
        apply() { writeFileSync(join(dir, 'profile.json'), JSON.stringify({ turns: 0, broken: true }), 'utf8') },
        verify() { return false },
      },
    },
  })
  assert.ok(res.failed >= 1)
  assert.equal(readFileSync(join(dir, 'profile.json'), 'utf8'), before)
  const acts = readActions().filter((a) => a.id === 'profile-missing' || a.id === 'profile-stale')
  assert.ok(acts.some((a) => a.status === 'failed-rolled-back' && a.rolledBack === true))
  assert.ok(readReflections().some((r) => r.topic === 'profile-missing' || r.topic === 'profile-stale'))
})

test('自愈：宿主指纹不一致列为需确认，不自动修', () => {
  const dir = process.env.DSH_SELF_ITERATION_DATA_DIR
  writeFileSync(join(dir, 'closeout.jsonl'), JSON.stringify({ at: Date.now(), coreFingerprint: 'oldfp', proactiveExit: 0, failed: false, correctionsOpen: 0 }) + '\n', 'utf8')
  const c = discover()
  const fp = c.find((x) => x.id === 'host-fingerprint')
  assert.ok(fp)
  assert.equal(fp.autoFixable, false)
  assert.match(fp.needsConfirm, /热重载|观察一轮/)
})

test('探针：六域字段齐全并写入 probes.json', () => {
  const p = collectProbes()
  for (const k of ['runtime', 'config', 'memory', 'plugins', 'behavior', 'external']) assert.ok(p[k], k)
  assert.equal(p.external.status, 'not-configured')
  assert.ok(typeof p.runtime.fingerprintMatch === 'boolean')
  assert.ok(readProbes()?.at)
})

test('自愈：清理 signals-state 非会话键；生成规则候选与运行报告', () => {
  const dir = process.env.DSH_SELF_ITERATION_DATA_DIR
  writeFileSync(join(dir, 'signals-state.json'), JSON.stringify({ unknown: { events: 1 }, 'session-x': { events: 2 } }), 'utf8')
  const res = runSelfHealing()
  assert.equal(res.failed, 0, JSON.stringify(res.actions.map((a) => a.id + ':' + a.status + ':' + String(a.error ?? '').slice(0, 80))))
  assert.equal(readFileSync(join(dir, 'signals-state.json'), 'utf8').includes('unknown'), false)
  assert.ok(existsSync(join(dir, 'rule-candidates.jsonl')))
  assert.ok(existsSync(join(dir, 'self-iteration-report.md')))
  assert.ok(readFileSync(join(dir, 'self-iteration-report.md'), 'utf8').includes('自迭代运行报告'))
})

test('轮转与候选批准：actions 超窗归档、approved 候选被策略读取', async () => {
  const dir = process.env.DSH_SELF_ITERATION_DATA_DIR
  const { rotateLogs, approveCandidates, buildRuleCandidates } = await import('../packages/core/lib/self-heal.mjs')
  const { deriveStrategy } = await import('../packages/core/lib/strategy.mjs')
  writeFileSync(join(dir, 'actions.jsonl'), Array.from({ length: 600 }, (_, i) => JSON.stringify({ at: 'x', id: 'a' + i, status: 'observe' })).join('\n') + '\n', 'utf8')
  const rot = rotateLogs()
  assert.equal(rot['actions.jsonl'], 100)
  assert.equal(readFileSync(join(dir, 'actions.jsonl'), 'utf8').trim().split('\n').length, 500)
  buildRuleCandidates()
  approveCandidates()
  const rows = readFileSync(join(dir, 'rule-candidates.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(rows.some((r) => r.kind === 'rule' && r.status === 'approved'))
  const profile = { turns: 20, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: false, correctionHotspots: {} }
  const s = deriveStrategy(profile, '继续', { ruleStatus: {}, context: { repeat: true } })
  assert.ok(s.rules.some((x) => x.includes('重复要求')), JSON.stringify(s.rules))
})
