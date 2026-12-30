#!/usr/bin/env node
// 效果层：记录每条策略规则的命中，统计命中后 1–3 轮内同类纠正是否下降；
// 命中≥5 次且命中后纠正率不低于基线的规则自动停用（rule-status.json），可人工撤销恢复。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readCorrections, isMisjudgedCorrection, HOTSPOT_TOPICS } from './profile.mjs'

const EFFECTS = join(DATA_DIR, 'strategy-effects.jsonl')
const STATUS = join(DATA_DIR, 'rule-status.json')
const REPORT = join(DATA_DIR, 'effects-report.json')

export const RULE_TOPICS = {
  R2: ['objectScope', 'ambiguity'],
  R3: ['noVerify', 'incompleteness'],
  R4: ['style'],
  R5: ['style'],
  R6: ['ambiguity'],
  R7: ['style'],
}

export function loadRuleStatus() {
  try { return JSON.parse(readFileSync(STATUS, 'utf8')) } catch { return {} }
}
export function saveRuleStatus(s) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(STATUS, JSON.stringify(s, null, 2), 'utf8') } catch {}
}
export function recordStrategyHit(hit) {
  try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(EFFECTS, JSON.stringify(hit) + '\n', 'utf8') } catch {}
}
export function readHits() {
  if (!existsSync(EFFECTS)) return []
  const lines = readFileSync(EFFECTS, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  const out = []
  for (const l of lines) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}
export function readEffectReport() {
  try { return JSON.parse(readFileSync(REPORT, 'utf8')) } catch { return null }
}

/** 评估规则效果并更新 rule-status.json。数据不足时如实给出 baseline 与 hits。 */
export function evaluateEffects(opts = {}) {
  const now = opts.now ?? Date.now()
  const hits = opts.hits ?? readHits()
  const signals = (opts.signals ?? readSignals(2000)).filter(isValidSignal).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const corrections = (opts.corrections ?? readCorrections()).filter((c) => !isMisjudgedCorrection(c))
  const stats = {}
  const ensure = (id) => (stats[id] ??= { hits: 0, postCorrections: 0, rate: 0 })
  const hitWindows = []
  for (const h of hits) {
    const ids = Array.isArray(h.rules) ? h.rules : []
    const start = Number(h.atMs ?? Date.parse(h.at ?? 0))
    const later = signals.filter((s) => s.sessionId === h.sessionId && Date.parse(s.at) > start).slice(0, 3)
    const end = later.length ? Date.parse(later[later.length - 1].at) : now
    hitWindows.push({ start, end })
    for (const id of ids) {
      const st = ensure(id)
      st.hits += 1
      const topics = RULE_TOPICS[id] ?? []
      const post = corrections.filter((c) => Number(c.at) > start && Number(c.at) <= end && topics.some((t) => HOTSPOT_TOPICS[t]?.test(String(c.snippet ?? '')))).length
      st.postCorrections += post
    }
  }
  // 基线：未命中窗口的轮次，后续 3 轮内出现任意纠正的比例。
  const allWindows = []
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i]
    const later = signals.slice(i + 1, i + 4)
    if (!later.length) continue
    allWindows.push({ start: Date.parse(s.at), end: Date.parse(later[later.length - 1].at) })
  }
  const baseWindows = allWindows.filter((w) => !hitWindows.some((h) => Math.abs(h.start - w.start) < 1500))
  const baseline = baseWindows.length
    ? +(baseWindows.filter((w) => corrections.some((c) => Number(c.at) > w.start && Number(c.at) <= w.end)).length / baseWindows.length).toFixed(3)
    : 0
  const status = opts.ruleStatus ?? loadRuleStatus()
  for (const [id, st] of Object.entries(stats)) {
    st.rate = st.hits ? +(st.postCorrections / st.hits).toFixed(3) : 0
    if (st.hits >= 5 && st.rate > 0 && st.rate >= baseline) {
      status[id] = { status: 'disabled', since: new Date().toISOString(), reason: `命中${st.hits}次，命中后同类纠正率${st.rate}不低于基线${baseline}` }
    }
  }
  // 停用规则再评估：最近 10 轮无同类纠正且有足够信号 → 自动恢复（status=active）。
  const recentSig = signals.slice(-10)
  const recentStart = recentSig.length ? Date.parse(recentSig[0].at) : 0
  for (const [id, st] of Object.entries(status)) {
    if (st?.status !== 'disabled') continue
    const topics = RULE_TOPICS[id] ?? []
    const recentCorr = corrections.filter((c) => Number(c.at) > recentStart && topics.some((t) => HOTSPOT_TOPICS[t]?.test(String(c.snippet ?? '')))).length
    if (recentCorr === 0 && signals.length >= 10) status[id] = { status: 'active', since: new Date().toISOString(), reason: '最近10轮无同类纠正，自动恢复' }
  }
  saveRuleStatus(status)
  const report = {
    at: new Date().toISOString(),
    schemaVersion: 1,
    baseline,
    hitWindows: hitWindows.length,
    signals: signals.length,
    rules: stats,
    disabled: Object.entries(status).filter(([, v]) => v?.status === 'disabled').map(([k]) => k),
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('effects.mjs')) {
  console.log(JSON.stringify(evaluateEffects(), null, 2))
}
