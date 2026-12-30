#!/usr/bin/env node
// 自愈运行时：发现 → 诊断 → 修复 → 验证 → 学习。
// 发现来自数据健康检查、行为信号（重复要求/工具失败）、运行时指纹；修复只做白名单里的可逆动作
// （隔离脏信号、重建画像、重算效果、补偏好、重跑回测），每步先备份，验证失败自动回滚。
// 每次动作写 actions.jsonl；失败/被停用规则写 reflections.jsonl；修复后跑基准打分并归档（archive）。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readProfile, buildProfile } from './profile.mjs'
import { readEffectReport, evaluateEffects } from './effects.mjs'
import { readPreferences, bootstrapPreferences } from './preferences.mjs'
import { readBacktestReport, runBacktest } from './backtest.mjs'
import { coreFingerprint } from './hub-metrics.mjs'
import { scoreBenchmark, archiveVersion, adoptBest, readArchive } from './benchmark.mjs'

const ACTIONS = join(DATA_DIR, 'actions.jsonl')
const REFLECTIONS = join(DATA_DIR, 'reflections.jsonl')
const BACKUPS = join(DATA_DIR, 'backups')
const QUARANTINE = join(DATA_DIR, 'signals.quarantine.jsonl')
const CLOSEOUT = join(DATA_DIR, 'closeout.jsonl')
const nowIso = () => new Date().toISOString()

function readCloseout() {
  try {
    const lines = readFileSync(CLOSEOUT, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    return lines.length ? JSON.parse(lines[lines.length - 1]) : null
  } catch { return null }
}
export function readReflections() {
  if (!existsSync(REFLECTIONS)) return []
  const out = []
  for (const l of readFileSync(REFLECTIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}
export function readActions() {
  if (!existsSync(ACTIONS)) return []
  const out = []
  for (const l of readFileSync(ACTIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}

/** 发现 + 诊断：返回候选问题（每条带根因假设、证据、能否自动修）。 */
export function discover(opts = {}) {
  const out = []
  const raw = opts.signals ?? readSignals(2000)
  const valid = raw.filter(isValidSignal)
  const profile = opts.profile ?? readProfile()
  const effects = opts.effects ?? readEffectReport()
  const bt = opts.backtest ?? readBacktestReport()
  const prefs = opts.preferences ?? readPreferences()
  const lastSigAt = valid.length ? Date.parse(valid[valid.length - 1].at) : 0

  const bad = raw.filter((s) => !isValidSignal(s))
  if (bad.length) out.push({ id: 'dirty-signals', kind: 'data-health', severity: 'medium', title: `signals.jsonl 有 ${bad.length} 条无效记录（空轮/无会话 id）`, evidence: `invalid=${bad.length} valid=${valid.length}`, rootCause: '历史脏数据或外部脚本写入；isValidSignal 过滤后仍留在文件里', autoFixable: true, fixer: 'quarantine-signals' })
  if (valid.length && (!profile || !(profile.turns > 0))) out.push({ id: 'profile-missing', kind: 'data-health', severity: 'medium', title: '有有效信号但没有画像', evidence: `validSignals=${valid.length}`, rootCause: '画像未生成或 turns=0', autoFixable: true, fixer: 'rebuild-profile' })
  else if (valid.length && profile && lastSigAt && Date.parse(profile.builtAt ?? 0) < lastSigAt - 1000) out.push({ id: 'profile-stale', kind: 'data-health', severity: 'low', title: '画像落后于最新信号', evidence: `builtAt=${profile.builtAt} lastSignal=${valid[valid.length - 1].at}`, rootCause: '每5轮或10分钟才重建，或上轮收尾未重建', autoFixable: true, fixer: 'rebuild-profile' })
  if (valid.length && (!effects || (lastSigAt && Date.parse(effects.at ?? 0) < lastSigAt - 1000))) out.push({ id: 'effects-stale', kind: 'data-health', severity: 'low', title: '效果报告落后于最新信号', evidence: `effectsAt=${effects?.at ?? 'missing'} lastSignal=${valid[valid.length - 1]?.at}`, rootCause: '效果评估未在本轮执行', autoFixable: true, fixer: 'refresh-effects' })
  if (!prefs.some((p) => p.status === 'active')) out.push({ id: 'preferences-missing', kind: 'data-health', severity: 'medium', title: '偏好层没有 active 条目', evidence: `preferences=${prefs.length}`, rootCause: '偏好层未初始化或全部 retired', autoFixable: true, fixer: 'bootstrap-preferences' })
  if (!bt) out.push({ id: 'backtest-missing', kind: 'learning', severity: 'medium', title: '离线回测报告缺失', evidence: 'backtest-report.json 不存在', rootCause: '回测未运行', autoFixable: true, fixer: 'rerun-backtest' })
  else if (bt.ok === false) out.push({ id: 'backtest-failed', kind: 'learning', severity: 'high', title: '离线回测未通过', evidence: `falsePositiveRate=${bt.falsePositiveRate} r2OnQuestion=${bt.r2OnQuestion}`, rootCause: '策略规则误触发（回归），不能自动改判据，需人工检查', autoFixable: false })

  const recent = valid.slice(-20)
  const repeats = recent.filter((s) => s.repeatRequest).length
  if (repeats >= 2) out.push({ id: 'repeat-requests', kind: 'behavior', severity: 'low', title: `近 ${recent.length} 轮有 ${repeats} 次重复要求`, evidence: `repeatRequest=${repeats}`, rootCause: '用户重复同一要求，可能上轮未做到位', autoFixable: false })
  const failures = recent.reduce((a, s) => a + (s.toolFailures ?? 0), 0)
  const calls = recent.reduce((a, s) => a + (s.tools?.length ?? 0), 0)
  if (calls >= 5 && failures / calls > 0.1) out.push({ id: 'tool-failures', kind: 'behavior', severity: 'medium', title: `近20轮工具失败率 ${(failures / calls * 100).toFixed(1)}%（${failures}/${calls}）`, evidence: 'tool/result data.error', rootCause: '工具调用失败偏多，检查参数或环境', autoFixable: false })

  const co = opts.closeout ?? readCloseout()
  if (co && co.coreFingerprint && co.coreFingerprint !== coreFingerprint()) out.push({ id: 'host-fingerprint', kind: 'runtime', severity: 'high', title: `宿主未加载最新代码（${co.coreFingerprint} ≠ ${coreFingerprint()}）`, evidence: 'closeout.jsonl 最新记录', rootCause: '宿主进程启动后不重载 ESM 模块', autoFixable: false, needsConfirm: '重启 DSH' })
  return out
}

const FIXERS = {
  'quarantine-signals': {
    files: ['signals.jsonl'],
    apply() {
      const rows = readSignals(2000)
      const valid = rows.filter(isValidSignal)
      const bad = rows.filter((s) => !isValidSignal(s))
      if (bad.length) appendFileSync(QUARANTINE, bad.map((b) => JSON.stringify(b)).join('\n') + '\n', 'utf8')
      writeFileSync(join(DATA_DIR, 'signals.jsonl'), valid.map((v) => JSON.stringify(v)).join('\n') + (valid.length ? '\n' : ''), 'utf8')
    },
    verify() { return readSignals(2000).every(isValidSignal) },
  },
  'rebuild-profile': {
    files: ['profile.json'],
    apply() { buildProfile() },
    verify() { const p = readProfile(); return !!(p && p.turns > 0) },
  },
  'refresh-effects': {
    files: ['effects-report.json', 'rule-status.json'],
    apply() { evaluateEffects() },
    verify() { return !!readEffectReport() },
  },
  'bootstrap-preferences': {
    files: ['preferences.jsonl'],
    apply() { bootstrapPreferences() },
    verify() { return readPreferences().some((p) => p.status === 'active') },
  },
  'rerun-backtest': {
    files: ['backtest-report.json'],
    apply() { runBacktest() },
    verify() { const b = readBacktestReport(); return !!(b && b.ok) },
  },
}

/** 修复：备份 → 应用 → 验证 → 失败回滚；写 actions 与 reflections。 */
export function runSelfHealing(opts = {}) {
  const at = nowIso()
  const stamp = at.replace(/[:.]/g, '-')
  const candidates = discover(opts)
  const actions = []
  let fixed = 0, failed = 0, skipped = 0
  for (const c of candidates) {
    const base = { at: nowIso(), id: c.id, kind: c.kind, severity: c.severity, title: c.title, evidence: c.evidence, rootCause: c.rootCause }
    const fixer = c.autoFixable ? (opts.fixers?.[c.fixer] ?? FIXERS[c.fixer]) : null
    if (!fixer) {
      skipped += 1
      actions.push({ ...base, action: 'none', status: c.needsConfirm ? 'needs-confirm' : 'observe', needsConfirm: c.needsConfirm ?? null })
      continue
    }
    const backup = []
    for (const f of fixer.files ?? []) {
      const p = join(DATA_DIR, f); const existed = existsSync(p)
      let dst = null
      if (existed) { mkdirSync(join(BACKUPS, stamp), { recursive: true }); dst = join(BACKUPS, stamp, f); copyFileSync(p, dst) }
      backup.push({ file: f, existed, dst })
    }
    let verified = false
    let error = null
    try { fixer.apply() } catch (e) { error = String(e?.message ?? e).slice(0, 200) }
    if (!error) { try { verified = !!fixer.verify() } catch (e) { error = String(e?.message ?? e).slice(0, 200) } }
    let rolledBack = false
    if (!verified) {
      for (const b of [...backup].reverse()) {
        const p = join(DATA_DIR, b.file)
        try { if (b.existed && b.dst) copyFileSync(b.dst, p); else rmSync(p, { force: true }) } catch {}
      }
      rolledBack = true
      failed += 1
      try {
        appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic: c.id, cause: error ?? 'verify-failed', lesson: `修复动作 ${c.fixer} 未通过验证，已回滚`, nextTime: '检查修复前置条件与验证用例，不自动重试' }) + '\n', 'utf8')
      } catch {}
    } else fixed += 1
    actions.push({ ...base, action: c.fixer, status: verified ? 'fixed' : 'failed-rolled-back', verified, rolledBack, error, backup: backup.map((b) => b.file) })
  }
  for (const a of actions) { try { appendFileSync(ACTIONS, JSON.stringify(a) + '\n', 'utf8') } catch {} }
  // 被停用的规则写反思（同一规则只记一次）。
  try {
    const eff = opts.effects ?? readEffectReport()
    const existing = new Set(readReflections().map((r) => r.topic))
    for (const id of eff?.disabled ?? []) {
      const topic = 'rule-disabled:' + id
      if (!existing.has(topic)) appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic, cause: '效果评估未优于基线', lesson: `规则 ${id} 已自动停用`, nextTime: '检查该规则触发条件，恢复前重跑回测' }) + '\n', 'utf8')
    }
  } catch {}
  // 学习：基准打分 + 归档 + 择优（只有发生修复或尚无档案时才新增版本）。
  let bench = null, archived = null, adopt = null
  try {
    bench = scoreBenchmark()
    if (fixed > 0 || !readArchive().length) {
      archived = archiveVersion({ label: `self-heal ${at}`, change: actions.filter((a) => a.status === 'fixed').map((a) => a.id).join(',') || 'baseline', score: bench })
      adopt = adoptBest()
    }
  } catch {}
  return { at, candidates: candidates.length, fixed, failed, skipped, actions, bench, archived, adopt }
}

if (process.argv[1]?.endsWith('self-heal.mjs')) {
  console.log(JSON.stringify(runSelfHealing(), null, 2))
}
