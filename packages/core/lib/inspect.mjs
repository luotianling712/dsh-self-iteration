#!/usr/bin/env node
// 后台巡检 CLI（v4.1 C 阶段）：探针 → 发现 → 诊断落盘 → 若无待办则登记一条“假设生成请求”。
// 宿主用 setInterval 以子进程调用（不阻塞事件循环），也可手动跑；只读，不修任何东西。
import { collectProbes } from './probes.mjs'
import { discover } from './self-heal.mjs'
import { diagnoseAll } from './diagnose.mjs'
import { buildBrief, openRequests, requestHypothesis } from './hypothesize.mjs'
import { traceStats } from './trace.mjs'
import { readCorrections } from './profile.mjs'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export function inspect({ request = true } = {}) {
  const at = new Date().toISOString()
  const probes = collectProbes()
  const candidates = discover({ probes })
  const diag = diagnoseAll()
  const traces = traceStats(50)
  let req = null
  if (request && !openRequests().length) {
    const brief = buildBrief({ probes, traceStats: traces, candidates, corrections: readCorrections() })
    req = requestHypothesis({ brief, reason: 'inspection' })
  }
  const report = { at, candidates: candidates.length, diagnosed: diag.diagnosed, needsMoreEvidence: diag.needsMoreEvidence, openRequests: openRequests().length, requestId: req?.id ?? null }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, 'inspect-report.json'), JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('inspect.mjs')) {
  console.log(JSON.stringify(inspect(), null, 2))
}
