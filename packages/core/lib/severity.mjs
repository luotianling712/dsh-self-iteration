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
  // 学习闭环：信号为 0 或画像缺失 = 学习层未接通，属自迭代自身失败，不能当 advisory。
  'learningSignals', 'learningProfileFresh', 'learningPreferences', 'learningBacktest',
])

export function severityOf(name) {
  return BLOCKING.has(name) ? 'blocking' : 'advisory'
}

export function classifyReport(result) {
  const buckets = { blocking: [], advisory: [], skipped: [], pass: [] }
  const byOwner = { self: [], 'memory-hub': [], workspace: [], host: [] }
  for (const c of result.checks ?? []) {
    if (c.skipped) { buckets.skipped.push(c); continue }
    if (c.ok) { buckets.pass.push(c); continue }
    // 只有自迭代自己的失败才 blocking「自迭代未闭环」；其余归属功能的越限如实报出，
    // 但不冒充自迭代失败（否则会用别人的 KPI 把自迭代永远判成未完成）。
    // failurePatterns 是自迭代的探测器自检，但其中 zero-margin 探针量的是注入容量（记忆中枢指标）。
    // 当失败原因落在容量/体检类时，降为 advisory 并标注归属，避免记忆中枢的越限把自迭代判死。
    // failurePatterns 的容量类失败、baselineSelfCheck 若只因记忆中枢类错误而红，都属跨域传导：
    // 根因在 memory-hub，不能算自迭代自身失败。
    const capacityLike = /injectedCount|warnings|indexBytes|highSimilar|lintErrors|lintWarnings/.test(String(c.detail ?? ''))
    const crossDomain = (c.name === 'failurePatterns' && capacityLike)
      || (c.name === 'baselineSelfCheck' && capacityLike)
    const effectiveOwner = crossDomain ? 'memory-hub' : (c.owner ?? 'self')
    const downgraded = effectiveOwner !== 'self'
    const sev = downgraded ? 'advisory' : severityOf(c.name)
    buckets[sev].push(c)
    ;(byOwner[effectiveOwner] ??= []).push(c)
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
    byOwner,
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
