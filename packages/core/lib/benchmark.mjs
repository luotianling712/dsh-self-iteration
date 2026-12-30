#!/usr/bin/env node
// 自迭代基准与版本档案（archive）：
// - 固定基准打分（离线回测指标 + 数据健康指标），任何规则/判据/修复/代码改动都跑同一基准；
// - 候选版本写入 archive.jsonl，按分数择优采用（adopted），旧版本保留可回退（superseded）。
// 设计依据：DGM/SICA 的「实证验证 + 保留档案」；不是靠自我声称，而是靠同一基准的分数。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readBacktestReport, runBacktest } from './backtest.mjs'
import { readEffectReport } from './effects.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readPreferences } from './preferences.mjs'
import { readProfile } from './profile.mjs'
import { coreFingerprint } from './hub-metrics.mjs'

const ARCHIVE = join(DATA_DIR, 'archive.jsonl')
const BENCH = join(DATA_DIR, 'benchmark.json')

export function readBenchmark() {
  try { return JSON.parse(readFileSync(BENCH, 'utf8')) } catch { return null }
}

/** 固定基准打分：回测 ok 权重最高；数据健康项各计分。value 越高越好。 */
export function scoreBenchmark(opts = {}) {
  const bt = opts.backtest ?? readBacktestReport() ?? runBacktest()
  const signals = (opts.signals ?? readSignals(2000)).filter(isValidSignal)
  const profile = opts.profile ?? readProfile()
  const prefs = opts.preferences ?? readPreferences()
  const effects = opts.effects ?? readEffectReport()
  const score = {
    at: new Date().toISOString(),
    fingerprint: coreFingerprint(),
    backtest: { ok: !!bt?.ok, falsePositiveRate: bt?.falsePositiveRate ?? 1, r2OnQuestion: bt?.r2OnQuestion ?? 1, total: bt?.total ?? 0 },
    health: {
      validSignals: signals.length,
      profileFresh: !!(profile && profile.turns > 0),
      preferencesActive: prefs.filter((p) => p.status === 'active').length,
      effectsReport: !!effects,
      disabledRules: effects?.disabled?.length ?? 0,
    },
  }
  score.value = (score.backtest.ok ? 50 : 0)
    + (score.backtest.falsePositiveRate === 0 ? 20 : 0)
    + (score.backtest.r2OnQuestion === 0 ? 10 : 0)
    + (score.health.profileFresh ? 5 : 0)
    + Math.min(5, score.health.preferencesActive)
    + (score.health.effectsReport ? 5 : 0)
    + Math.min(5, score.health.validSignals)
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(BENCH, JSON.stringify(score, null, 2), 'utf8') } catch {}
  return score
}

export function readArchive() {
  if (!existsSync(ARCHIVE)) return []
  const out = []
  for (const l of readFileSync(ARCHIVE, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}
function writeArchive(rows) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(ARCHIVE, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8') } catch {}
}

/** 候选版本入库（status=candidate），返回新版本号。 */
export function archiveVersion({ label = '', change = '', score = null, status = 'candidate' } = {}) {
  const rows = readArchive()
  const version = rows.reduce((m, r) => Math.max(m, Number(r.version) || 0), 0) + 1
  const rec = { version, at: new Date().toISOString(), label, change, value: score?.value ?? null, score: score ?? null, status }
  rows.push(rec)
  writeArchive(rows)
  return rec
}

/** 择优：在候选里取 value 最高的；若高于当前 adopted（或尚无 adopted）则采用，旧 adopted 标记 superseded。 */
export function adoptBest() {
  const rows = readArchive()
  const adopted = rows.filter((r) => r.status === 'adopted').sort((a, b) => (b.value ?? -1) - (a.value ?? -1))[0]
  const candidates = rows.filter((r) => r.status === 'candidate' && Number.isFinite(r.value)).sort((a, b) => b.value - a.value)
  const best = candidates[0]
  if (!best) return { adopted: adopted?.version ?? null, changed: false, reason: 'no-candidate' }
  if (!adopted || best.value > adopted.value) {
    for (const r of rows) if (r.status === 'adopted') r.status = 'superseded'
    const target = rows.find((r) => r.version === best.version)
    if (target) target.status = 'adopted'
    writeArchive(rows)
    return { adopted: best.version, previous: adopted?.version ?? null, changed: true, value: best.value }
  }
  return { adopted: adopted.version, changed: false, reason: 'not-better', candidate: best.version, candidateValue: best.value, adoptedValue: adopted.value }
}

/** 回退到指定版本（把该版本标为 adopted，其余 adopted 标 superseded）；只改档案状态，不改文件。 */
export function rollbackTo(version) {
  const rows = readArchive()
  const target = rows.find((r) => r.version === Number(version))
  if (!target) return { ok: false, reason: 'version-not-found' }
  for (const r of rows) if (r.status === 'adopted') r.status = 'superseded'
  target.status = 'adopted'
  writeArchive(rows)
  return { ok: true, adopted: target.version }
}

if (process.argv[1]?.endsWith('benchmark.mjs')) {
  const args = process.argv.slice(2)
  if (args[0] === '--rollback') { console.log(JSON.stringify(rollbackTo(args[1]))); process.exit(0) }
  const score = scoreBenchmark()
  let rec = null
  if (args.includes('--archive')) rec = archiveVersion({ label: args[args.indexOf('--label') + 1] ?? 'manual', change: args[args.indexOf('--change') + 1] ?? '', score })
  const adopt = args.includes('--archive') ? adoptBest() : null
  console.log(JSON.stringify({ score, archived: rec, adopt }, null, 2))
}
