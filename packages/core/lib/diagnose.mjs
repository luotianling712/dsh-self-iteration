#!/usr/bin/env node
// D 阶段（v4.1）：实验式诊断。对候选构造竞争假设、取证、给可执行复现。
// 复现语义：`node packages/core/lib/diagnose.mjs --repro <candId>`，exit 0 = 问题仍在（复现成功），exit 2 = 无法复现/无判据。
// 取证据预算：每条证据 ≤200 字、每候选最多 4 条；无法判定的候选标 needs-more-evidence，进确认队列，不静默丢弃。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { coreFingerprint } from './domains/hub/hub-metrics.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readProbes } from './probes.mjs'
import { readProfile, readCorrections, isMisjudgedCorrection } from './profile.mjs'
import { readPreferences } from './preferences.mjs'
import { traceStats } from './trace.mjs'
import { discover } from './self-heal.mjs'
import { detectDataRoot } from './data-root.mjs'

export const DIAGNOSTICS = join(DATA_DIR, 'diagnostics.jsonl')
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10)

const LAYERS = {
  'data-health': 'data',
  runtime: 'runtime',
  config: 'config',
  memory: 'memory',
  behavior: 'behavior',
  learning: 'learning',
  invariant: 'strategy',
  rule: 'strategy',
  'playbook-candidate': 'repair',
  delivery: 'delivery',
}

function lastCloseout() {
  try {
    const ls = readFileSync(join(DATA_DIR, 'closeout.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean)
    return ls.length ? JSON.parse(ls[ls.length - 1]) : null
  } catch { return null }
}

/** 一次性收集诊断所需的 live 证据（只读，全部读盘）。 */
export function gatherContext() {
  const probes = readProbes()
  const sig = readSignals(2000)
  const invalid = sig.filter((s) => !isValidSignal(s)).length
  const valid = sig.filter(isValidSignal)
  const unknownKind = valid.filter((s) => (s.instructionKind ?? 'unknown') === 'unknown').length
  const profile = readProfile()
  const corrections = readCorrections()
  const openCorrections = corrections.filter((c) => c.status !== 'closed' && !isMisjudgedCorrection(c)).length
  return {
    signals: { total: sig.length, valid: valid.length, invalid },
    unknownKind,
    probes,
    dataRoot: (() => { try { return detectDataRoot({ probes }) } catch { return null } })(),
    profile,
    preferences: readPreferences(),
    corrections,
    openCorrections,
    closeout: lastCloseout(),
    traces: traceStats(50),
    diskFp: coreFingerprint(),
  }
}

// 复现判据：候选 id → 现在是否仍成立（true = 问题仍在）。没有判据的返回 null。
const PREDICATES = {
  'dirty-signals': (c) => c.signals.invalid > 0,
  'profile-missing': (c) => !(c.profile && c.profile.turns > 0),
  'profile-stale': (c) => !!(c.profile && Date.now() - Date.parse(c.profile.builtAt ?? 0) > 86400000),
  'effects-stale': (c) => { try { const e = JSON.parse(readFileSync(join(DATA_DIR, 'effects-report.json'), 'utf8')); return Date.now() - Date.parse(e.at ?? 0) > 86400000 } catch { return true } },
  'preferences-missing': (c) => !c.preferences.some((p) => p.status === 'active'),
  'backtest-missing': () => !existsSync(join(DATA_DIR, 'backtest-report.json')),
  'backtest-failed': () => { try { return JSON.parse(readFileSync(join(DATA_DIR, 'backtest-report.json'), 'utf8')).ok === false } catch { return true } },
  'install-drift': (c) => ((c.probes?.plugins?.missingInstalled?.length ?? 0) + (c.probes?.plugins?.mismatched?.length ?? 0)) > 0,
  'config-missing': (c) => c.probes?.config?.profilePatch === false,
  'data-root-lost': (c) => !!(c.dataRoot && c.dataRoot.present),
  'memory-missing': (c) => c.probes?.memory?.memoryDirExists === false,
  'closeout-stale': (c) => c.probes?.runtime?.closeoutFresh === false,
  'tool-failures': (c) => c.traces.failureRate > 0.1,
  'open-corrections': (c) => c.openCorrections > 0,
  'host-fingerprint': (c) => !!(c.closeout?.coreFingerprint && c.closeout.coreFingerprint !== c.diskFp),
  'repeat-requests': (c) => (c.probes?.behavior?.repeatRequests ?? 0) >= 2,
  'baseline-drift': (c) => c.signals.valid >= 5 && c.unknownKind / Math.max(c.signals.valid, 1) > 0.5,
}

function clip(s, n = 200) { return String(s ?? '').slice(0, n) }

/** 竞争假设：同一现象至少两条可区分解释，各带支撑/反驳证据。 */
function buildHypotheses(cand, ctx) {
  const pl = ctx.probes?.plugins ?? {}
  const base = []
  if (cand.id === 'install-drift') {
    base.push({
      claim: '同步安装副本未完成（源与副本哈希不一致）',
      supported: ((pl.mismatched?.length ?? 0) + (pl.missingInstalled?.length ?? 0)) > 0,
      evidence: [`缺 ${(pl.missingInstalled ?? []).join(',') || '无'}；不一致 ${(pl.mismatched ?? []).join(',') || '无'}`],
    })
    base.push({
      claim: '宿主加载的是旧副本（代码未重载）',
      supported: !!(ctx.closeout?.coreFingerprint && ctx.closeout.coreFingerprint !== ctx.diskFp),
      evidence: [`closeout=${ctx.closeout?.coreFingerprint ?? '无'} 磁盘=${ctx.diskFp}`],
    })
  } else if (cand.id === 'dirty-signals') {
    base.push({ claim: '历史脏数据写入时未校验', supported: ctx.signals.invalid > 0, evidence: [`invalid=${ctx.signals.invalid}/${ctx.signals.total}`] })
    base.push({ claim: '外部脚本直接追加了不完整行', supported: ctx.signals.invalid > 0, evidence: ['signals.jsonl 存在空轮或无 sessionId 行'] })
  } else if (cand.id === 'host-fingerprint') {
    base.push({ claim: '宿主进程启动后不重载 ESM', supported: PREDICATES['host-fingerprint'](ctx), evidence: ['LOADED_FINGERPRINT 与磁盘指纹不一致'] })
    base.push({ claim: '安装副本落后于源码（重启也会加载旧代码）', supported: ((pl.mismatched?.length ?? 0) > 0), evidence: [`不一致 ${(pl.mismatched ?? []).length} 个文件`] })
  } else if (cand.id === 'tool-failures') {
    base.push({ claim: '参数或环境错误导致失败', supported: ctx.traces.failureRate > 0.1, evidence: [`failureRate=${ctx.traces.failureRate}`] })
    base.push({ claim: '失败集中在同一工具（序列重复）', supported: ctx.traces.retries > 0, evidence: [`retries=${ctx.traces.retries}`] })
  } else if (cand.id === 'open-corrections') {
    base.push({ claim: '纠正未落到机制层（口径已写但未执行）', supported: ctx.openCorrections > 0, evidence: [`open=${ctx.openCorrections}`] })
    base.push({ claim: '纠正本身是误判（需撤销通道）', supported: ctx.corrections.some(isMisjudgedCorrection), evidence: ['corrections.jsonl 存在误判标记'] })
  } else if (cand.id === 'data-root-lost') {
    const dr = ctx.dataRoot ?? {}
    base.push({
      claim: '数据根被整体清空：记忆/配置/会话同时为空，且镜像里有同名数据',
      supported: !!(dr.present && dr.mirrorViable),
      evidence: [`${dr.hits ?? 0}/4 症状；镜像=${dr.mirrorPath ?? '无'}；镜像可用=${!!dr.mirrorViable}`],
    })
    base.push({
      claim: '只是单点配置或记忆目录缺失，其余是初始化未完成（不需要整体恢复）',
      supported: !!(dr.present && !dr.mirrorViable),
      evidence: [`镜像可用=${!!dr.mirrorViable}；会话数=${dr.home?.sessions ?? '?'}`],
    })
  } else {
    base.push({ claim: '表层现象由已知机制缺口引起', supported: !!cand.rootCause, evidence: [clip(cand.rootCause)] })
    base.push({ claim: '现象只是观测口径偏差（阈值/采样）', supported: false, evidence: [clip(cand.evidence)] })
  }
  return base
}

/** 结构化诊断：{layer, trigger, hypotheses, evidence, repro, confidence, predictedFix, status}。 */
export function diagnose(cand, ctx = null) {
  const c = ctx ?? gatherContext()
  const layer = LAYERS[cand.kind] ?? 'unknown'
  const hypotheses = buildHypotheses(cand, c)
  const predicate = PREDICATES[cand.id]
  const present = predicate ? !!predicate(c) : null
  const evidence = hypotheses.map((h) => ({ source: 'probes/traces/corrections', claim: h.claim, supported: h.supported, detail: clip(h.evidence.join('；')) }))
  const supported = hypotheses.filter((h) => h.supported).length
  const repro = predicate
    ? { kind: 'command', command: `node packages/core/lib/diagnose.mjs --repro ${cand.id}`, exit0Means: 'problem-present' }
    : null
  const status = predicate ? 'diagnosed' : 'needs-more-evidence'
  const confidence = predicate ? +(supported / Math.max(hypotheses.length, 1) * (present ? 0.9 : 0.5)).toFixed(2) : 0.2
  return {
    id: 'diag-' + hash(cand.id + Date.now()),
    at: new Date().toISOString(),
    candidate: cand.id,
    layer,
    trigger: clip(cand.title, 120),
    hypotheses,
    evidence,
    present,
    repro,
    confidence,
    predictedFix: cand.autoFixable ? `执行修复动作 ${cand.fixer ?? '?'}` : (cand.needsConfirm ? `人工确认：${cand.needsConfirm}` : '记录观察，无自动修复'),
    status,
  }
}

export function reproCheck(id) {
  const ctx = gatherContext()
  const predicate = PREDICATES[id]
  if (!predicate) return { id, reproducible: null, present: null, reason: 'no-predicate' }
  const present = !!predicate(ctx)
  return { id, reproducible: present, present, reason: present ? 'problem-present' : 'problem-absent' }
}

export function readDiagnostics() {
  try {
    return readFileSync(DIAGNOSTICS, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}
function record(d) {
  mkdirSync(DATA_DIR, { recursive: true })
  appendFileSync(DIAGNOSTICS, JSON.stringify(d) + '\n', 'utf8')
  // 轮转：只保留最近 500 条，防止 30/60 分钟巡检让诊断台账无限膨胀。
  try {
    const lines = readFileSync(DIAGNOSTICS, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    if (lines.length > 500) writeFileSync(DIAGNOSTICS, lines.slice(-500).join('\n') + '\n', 'utf8')
  } catch {}
}

/** 对当前全部候选跑诊断（宿主巡检与 CLI 共用）。 */
export function diagnoseAll({ persist = true } = {}) {
  let cands = []
  try { cands = discover() } catch {}
  const ctx = gatherContext()
  const out = cands.map((cand) => diagnose(cand, ctx))
  if (persist) for (const d of out) record(d)
  return { total: out.length, diagnosed: out.filter((d) => d.status === 'diagnosed').length, needsMoreEvidence: out.filter((d) => d.status === 'needs-more-evidence').length, diagnostics: out }
}

if (process.argv[1]?.endsWith('diagnose.mjs')) {
  const args = process.argv.slice(2)
  const flag = args[0]
  if (flag === '--repro') {
    const r = reproCheck(args[1])
    console.log(JSON.stringify(r, null, 2))
    process.exitCode = r.present ? 0 : 2
  } else if (flag === '--all') {
    const r = diagnoseAll()
    console.log(JSON.stringify({ total: r.total, diagnosed: r.diagnosed, needsMoreEvidence: r.needsMoreEvidence, items: r.diagnostics.map((d) => ({ candidate: d.candidate, layer: d.layer, status: d.status, confidence: d.confidence, repro: d.repro?.command ?? null })) }, null, 2))
  } else if (flag === '--id') {
    const ctx = gatherContext()
    let c = null
    try { c = discover().find((x) => x.id === args[1]) } catch {}
    if (!c) { console.log(JSON.stringify({ error: 'candidate-not-found', id: args[1] }, null, 2)); process.exitCode = 2 }
    else { const d = diagnose(c, ctx); record(d); console.log(JSON.stringify(d, null, 2)) }
  } else if (flag === '--list') {
    console.log(JSON.stringify(readDiagnostics().slice(-10), null, 2))
  } else {
    console.log('usage: diagnose.mjs --all | --id <candId> | --repro <candId> | --list')
  }
}
