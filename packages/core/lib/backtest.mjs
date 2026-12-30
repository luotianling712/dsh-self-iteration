#!/usr/bin/env node
// 离线回测：用历史真实用户消息回放新策略，验收「明确指令不被注入先澄清」等门槛。
// 只读会话日志；报告写 DATA_DIR/backtest-report.json。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { findSessionLogs, decodeZstdMultiFrame } from './corrections.mjs'
import { classifyInstruction } from './instruction.mjs'
import { classifyTaskDetail, isSystemUserText } from './signals.mjs'
import { deriveStrategy } from './strategy.mjs'
import { readProfile } from './profile.mjs'

export const BACKTEST_FILE = join(DATA_DIR, 'backtest-report.json')
export const FALSE_POSITIVE_THRESHOLD = 0.05

export function readBacktestReport() {
  try { return JSON.parse(readFileSync(BACKTEST_FILE, 'utf8')) } catch { return null }
}

export function runBacktest(opts = {}) {
  const logs = opts.logs ?? findSessionLogs()
  const msgs = []
  for (const p of logs) {
    let evs = []
    try {
      evs = decodeZstdMultiFrame(readFileSync(p)).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { continue }
    for (const e of evs) {
      if (e.type !== 'user/message' || e.data?.source?.kind !== 'user') continue
      const txt = (e.data?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join(' ').trim()
      if (!txt || isSystemUserText(txt)) continue
      msgs.push({ text: txt, seq: e.seq })
    }
  }
  const profile = opts.profile ?? readProfile() ?? { turns: 20, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: false, correctionHotspots: {} }
  const counts = { instruction: 0, question: 0, correction: 0, authorization: 0, discussion: 0, unknown: 0 }
  const taskMix = {}
  let r2Triggered = 0, r2OnExplicitShort = 0, r2OnQuestion = 0, r3Triggered = 0, r4Triggered = 0, r5Triggered = 0, r6Triggered = 0, r7Triggered = 0
  const r2Samples = []
  for (const m of msgs) {
    const ins = classifyInstruction(m.text)
    counts[ins.kind] = (counts[ins.kind] ?? 0) + 1
    const detail = classifyTaskDetail(m.text, [])
    taskMix[detail.primary] = (taskMix[detail.primary] ?? 0) + 1
    const s = deriveStrategy(profile, m.text, { instruction: ins, taskDetail: detail, ruleStatus: {} })
    if (s.ruleIds.includes('R2')) {
      r2Triggered += 1
      if (ins.explicitShort) r2OnExplicitShort += 1
      if (ins.question) r2OnQuestion += 1
      if (r2Samples.length < 10) r2Samples.push(m.text.slice(0, 40))
    }
    if (s.ruleIds.includes('R3')) r3Triggered += 1
    if (s.ruleIds.includes('R4')) r4Triggered += 1
    if (s.ruleIds.includes('R5')) r5Triggered += 1
    if (s.ruleIds.includes('R6')) r6Triggered += 1
    if (s.ruleIds.includes('R7')) r7Triggered += 1
  }
  const explicitCount = counts.instruction + counts.authorization
  const falsePositiveRate = +(r2OnExplicitShort / Math.max(explicitCount, 1)).toFixed(4)
  const report = {
    at: new Date().toISOString(),
    total: msgs.length,
    counts,
    explicitCount,
    r2Triggered,
    r2OnExplicitShort,
    r2OnQuestion,
    r2Samples,
    r3Triggered,
    r4Triggered,
    r5Triggered,
    r6Triggered,
    r7Triggered,
    r7Rate: +(r7Triggered / Math.max(msgs.length, 1)).toFixed(3),
    taskMix,
    falsePositiveRate,
    threshold: FALSE_POSITIVE_THRESHOLD,
    ok: falsePositiveRate <= FALSE_POSITIVE_THRESHOLD && r2OnQuestion === 0,
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(BACKTEST_FILE, JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('backtest.mjs')) {
  console.log(JSON.stringify(runBacktest(), null, 2))
}
