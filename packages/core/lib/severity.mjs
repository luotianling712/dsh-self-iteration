#!/usr/bin/env node
// 分级报告：把机检检查结果按 blocking / advisory / n/a / pass 四桶输出。
// 总方案验收第 2 条：弱判据不得当门禁；n/a 不算失败，advisory 不阻断，blocking 才置 exit 非 0。
import { CHECK_CLASS } from './check-registry.mjs'

const BLOCKING = new Set([
  'lintErrors', 'indexBytes', 'triagePlugin', 'baselineSelfCheck',
  'noZeroMargin', 'growthBudget', 'failurePatterns',
  'invariantGatePositive', 'invariantGateNegative', 'registryMeta',
  'probeSelfTest', 'weeklyJudgeFuzz', 'classCandidates', 'anchorAudit',
  'discoveryIntake', 'baselineDiscovery',
  'behaviorRepeatCorrection', 'multiSourceCrossCheck', 'externalFixture',
  'criteriaSelfDescription', 'replayAudit', 'recoveryGate',
])

export function severityOf(name) {
  return BLOCKING.has(name) ? 'blocking' : 'advisory'
}

export function classifyReport(result) {
  const buckets = { blocking: [], advisory: [], skipped: [], pass: [] }
  for (const c of result.checks ?? []) {
    if (c.skipped) { buckets.skipped.push(c); continue }
    if (c.ok) { buckets.pass.push(c); continue }
    buckets[severityOf(c.name)].push(c)
  }
  const ok = buckets.blocking.length === 0
  return {
    ok,
    checkedAt: result.checkedAt ?? new Date().toISOString(),
    counts: {
      pass: buckets.pass.length,
      blocking: buckets.blocking.length,
      advisory: buckets.advisory.length,
      skipped: buckets.skipped.length,
    },
    buckets,
    categories: summarizeCategories(buckets),
  }
}

function summarizeCategories(buckets) {
  const out = {}
  for (const key of ['blocking', 'advisory']) {
    for (const c of buckets[key]) {
      for (const cat of CHECK_CLASS[c.name] ?? ['structural']) {
        out[cat] ??= { blocking: 0, advisory: 0 }
        out[cat][key] += 1
      }
    }
  }
  return out
}

export function formatReport(report) {
  const c = report.counts
  const lines = [
    '分级判定：' + (report.ok ? '无 blocking ✓' : 'blocking ' + c.blocking + ' 项 ✗'),
    `  pass=${c.pass} blocking=${c.blocking} advisory=${c.advisory} n/a=${c.skipped}`,
  ]
  for (const k of ['blocking', 'advisory']) {
    for (const x of report.buckets[k]) lines.push(`  [${k}] ${x.name} — ${x.detail}`)
  }
  return lines.join('\n')
}

if (process.argv[1]?.endsWith('severity.mjs')) {
  console.log(formatReport(classifyReport({ checks: [] })))
}
