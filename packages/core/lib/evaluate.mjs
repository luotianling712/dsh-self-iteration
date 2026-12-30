#!/usr/bin/env node
// G 阶段（v4.1）：前瞻登记评估 + 版本分流（A/B）。
// 锚集不依赖保管方：改动前登记“未来 N 轮真实会话”的预期指标（含内容哈希锁定，登记后不可改），改动后用未来数据验证。
// 指标必须取自用户侧信号（纠正率/追问率/工具失败率/中途打断），避免自评自。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readSignals, isValidSignal } from './signals.mjs'

export const EVALS = join(DATA_DIR, 'evaluations.jsonl')
export const VARIANT = join(DATA_DIR, 'variant.json')
const EVALS_LOCK = EVALS + '.lock'

const canonical = (obj) => JSON.stringify(obj, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v))
const sha = (s) => createHash('sha256').update(canonical(s)).digest('hex')
const rows = (f) => { try { return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

/**
 * 台账写回：临时文件 + rename（口径第 14 条原子写）；抢不到锁说明别处正在写，本轮跳过不覆盖。
 * 崩溃残留的锁按 mtime 30 秒判为过期回收——否则一次崩溃会让评估永远写不进台账。
 */
function withLedgerLock(fn) {
  try {
    const fd = openSync(EVALS_LOCK, 'wx')
    closeSync(fd)
  } catch {
    try {
      if (Date.now() - statSync(EVALS_LOCK).mtimeMs <= 30000) return { skipped: 'locked' }
      unlinkSync(EVALS_LOCK)
      const fd = openSync(EVALS_LOCK, 'wx')
      closeSync(fd)
    } catch { return { skipped: 'locked' } }
  }
  try { return fn() } finally { try { unlinkSync(EVALS_LOCK) } catch {} }
}

/**
 * 把已结算（met/missed）的结果写回 evaluations.jsonl。
 * 不落盘会让 weekly-review 的 criteria2 永远读到 met=0——判据 2 在台账层面永不可判定，
 * 实测已 met 也无法被周复核看见（2026-12-31 发现）。pending 不写，二次调用幂等，
 * 只改 status/evaluatedAt/actual，不动 hash 锁定的 change/metrics/horizonTurns。
 */
function persistSettled(results, now) {
  const settled = results.filter((r) => r.status === 'met' || r.status === 'missed')
  if (!settled.length) return { written: 0 }
  return withLedgerLock(() => {
    const all = readEvaluations()
    const byId = new Map(settled.map((r) => [r.id, r]))
    let written = 0
    for (const rec of all) {
      const s = byId.get(rec.id)
      if (!s || rec.status !== 'registered') continue
      rec.status = s.status
      rec.evaluatedAt = new Date(now).toISOString()
      rec.actual = s.actual
      written++
    }
    if (!written) return { written: 0 }
    mkdirSync(DATA_DIR, { recursive: true })
    const tmp = EVALS + '.tmp'
    writeFileSync(tmp, all.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    renameSync(tmp, EVALS)
    return { written }
  })
}

/** 登记一次前瞻评估：metrics 形如 [{metric:'correctionRate', op:'<=', value:0.1}]，horizonTurns 为未来轮数窗口。 */
export function registerEvaluation({ change = '', metrics = [], horizonTurns = 20, note = '', at = new Date().toISOString() } = {}) {
  const body = { change, metrics, horizonTurns }
  const id = 'eval-' + sha(body).slice(0, 10)
  const rec = { id, at, ...body, note, hash: sha(body), status: 'registered', evaluatedAt: null, actual: null }
  mkdirSync(DATA_DIR, { recursive: true })
  appendFileSync(EVALS, JSON.stringify(rec) + '\n', 'utf8')
  return rec
}
export function readEvaluations() { return rows(EVALS) }

/** 校验登记未被事后修改（改过则 tampered，该评估作废）。 */
export function verifyEvaluation(id) {
  const all = readEvaluations()
  const rec = all.find((r) => r.id === id)
  if (!rec) return { id, ok: false, reason: 'not-found' }
  const h = sha({ change: rec.change, metrics: rec.metrics, horizonTurns: rec.horizonTurns })
  return { id, ok: h === rec.hash, reason: h === rec.hash ? 'intact' : 'tampered' }
}

const METRICS = {
  correctionRate: (sigs, corrs) => { const t = sigs.length; return t ? +(corrs / t).toFixed(3) : 0 },
  followUpRate: (sigs) => { const t = sigs.length; return t ? +(sigs.filter((s) => s.repeatRequest || s.followUp).length / t).toFixed(3) : 0 },
  toolFailureRate: (sigs) => { const calls = sigs.reduce((a, s) => a + (s.tools?.length ?? 0), 0); const fails = sigs.reduce((a, s) => a + (s.toolFailures ?? 0), 0); return calls ? +(fails / calls).toFixed(3) : 0 },
  interruptedRate: (sigs) => { const t = sigs.length; return t ? +(sigs.filter((s) => s.interrupted).length / t).toFixed(3) : 0 },
}
const cmp = (a, op, b) => ({ '<=': a <= b, '<': a < b, '>=': a >= b, '>': a > b, '==': a === b }[op] ?? false)

/** 用“登记后产生的新信号”评估：met = 全部指标满足；missed = 任一不满足；样本不足 → pending。 */
export function evaluateDue({ signals = null, corrections = null, now = Date.now() } = {}) {
  const sig = (signals ?? readSignals(500)).filter(isValidSignal)
  const corrs = corrections ?? sig.filter((s) => s.correction || s.repeatRequest).length
  const results = []
  for (const rec of readEvaluations().filter((r) => r.status === 'registered')) {
    const since = Date.parse(rec.at)
    const window = sig.filter((s) => Date.parse(s.at ?? '') >= since)
    if (window.length < Math.min(5, rec.horizonTurns)) { results.push({ id: rec.id, status: 'pending', samples: window.length }); continue }
    const actual = {}
    for (const m of rec.metrics) {
      const fn = METRICS[m.metric]
      if (!fn) continue
      actual[m.metric] = fn(window, corrs)
    }
    const met = rec.metrics.every((m) => actual[m.metric] !== undefined && cmp(actual[m.metric], m.op, m.value))
    results.push({ id: rec.id, status: met ? 'met' : 'missed', samples: window.length, actual })
  }
  const persisted = persistSettled(results, now)
  return { total: results.length, met: results.filter((r) => r.status === 'met').length, missed: results.filter((r) => r.status === 'missed').length, pending: results.filter((r) => r.status === 'pending').length, persisted, results }
}

/** A/B 分流：同一会话始终落同一版本；未配置时返回 A。 */
export function selectVariant(sessionId, variants = ['A', 'B']) {
  const v = String(sessionId ?? '');
  const h = createHash('sha256').update(v).digest('hex');
  return variants[parseInt(h.slice(0, 4), 16) % variants.length]
}
export function readVariant() { try { return JSON.parse(readFileSync(VARIANT, 'utf8')) } catch { return { variants: ['A', 'B'], serving: 'A' } } }
export function writeVariant(v) { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(VARIANT, JSON.stringify(v, null, 2), 'utf8'); return v }

if (process.argv[1]?.endsWith('evaluate.mjs')) {
  const cmd = process.argv[2] || 'due'
  if (cmd === 'due') console.log(JSON.stringify(evaluateDue(), null, 2))
  else if (cmd === 'list') console.log(JSON.stringify(readEvaluations().slice(-10), null, 2))
  else if (cmd === 'variant') console.log(JSON.stringify(readVariant(), null, 2))
  else console.log('usage: evaluate.mjs due|list|variant')
}
