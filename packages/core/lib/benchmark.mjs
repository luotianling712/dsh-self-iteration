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
import { readSignals, isValidSignal, classifyTaskDetail } from './signals.mjs'
import { classifyInstruction } from './instruction.mjs'
import { deriveStrategy } from './strategy.mjs'
import { readPreferences } from './preferences.mjs'
import { readProfile } from './profile.mjs'
import { coreFingerprint } from './domains/hub/hub-metrics.mjs'

const ARCHIVE = join(DATA_DIR, 'archive.jsonl')
const BENCH = join(DATA_DIR, 'benchmark.json')

export function readBenchmark() {
  try { return JSON.parse(readFileSync(BENCH, 'utf8')) } catch { return null }
}

// 隐藏 holdout 套件：不参与规则生成、只用于 adopt 前的独立对照（防拟合可见测试）。
const HIDDEN = [
  ['继续', { r2: false }], ['重启吧', { r2: false }], ['按最优方案做', { r2: false }], ['你好', { r2: false }],
  ['为什么报错500', { r2: false }], ['将这个问题修复', { r2: false }], ['这个分类是谁来执行，会不会造成错误', { r2: false }],
  ['把那个弄一下', { r2: true }], ['帮我弄一下', { r2: true }],
  ['按最优方案把插件改完并验收', { r3: true }], ['简单说明一下如何运行', { r3: false }],
  ['按照你的方案修改后，自迭代功能是如何运行的', { r3: false }], ['继续把剩下的活干完，别问我', { r2: false }],
  ['这个文件里的函数为什么报错', { r2: false }], ['那个东西处理一下', { r2: true }],
]

export function runHiddenSuite(profile = null) {
  const p = profile ?? readProfile() ?? { turns: 10, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: true, correctionHotspots: {} }
  let pass = 0
  const failures = []
  for (const [text, exp] of HIDDEN) {
    const ins = classifyInstruction(text)
    const detail = classifyTaskDetail(text, [])
    const s = deriveStrategy(p, text, { instruction: ins, taskDetail: detail, ruleStatus: {}, context: {} })
    let ok = true
    if (exp.r2 !== undefined && s.ruleIds.includes('R2') !== exp.r2) ok = false
    if (exp.r3 !== undefined && s.ruleIds.includes('R3') !== exp.r3) ok = false
    if (ok) pass += 1
    else failures.push({ text, expect: exp, got: s.ruleIds })
  }
  return { total: HIDDEN.length, pass, score: +(pass / HIDDEN.length).toFixed(2), failures }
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
  const hidden = runHiddenSuite(profile)
  score.hidden = hidden
  score.value = (score.backtest.ok ? 30 : 0)
    + (score.backtest.falsePositiveRate === 0 ? 15 : 0)
    + (score.backtest.r2OnQuestion === 0 ? 10 : 0)
    + (score.health.profileFresh ? 5 : 0)
    + Math.min(5, score.health.preferencesActive)
    + (score.health.effectsReport ? 5 : 0)
    + Math.min(5, score.health.validSignals)
    + Math.round(hidden.score * 25)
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
  const candidates = rows.filter((r) => r.status === 'candidate' && Number.isFinite(r.value)).sort((a, b) => (b.value - a.value) || ((b.score?.hidden != null ? 1 : 0) - (a.score?.hidden != null ? 1 : 0)))
  const best = candidates[0]
  if (!best) return { adopted: adopted?.version ?? null, changed: false, reason: 'no-candidate' }
  // 迁移：旧 adopted 没有 hidden 分（旧版基准），而候选有 hidden 分时，让候选接替并重新评估。
  const adoptedLegacy = adopted && adopted.score?.hidden == null
  if (!adopted || best.value > adopted.value || (adoptedLegacy && best.score?.hidden != null)) {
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
