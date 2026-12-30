#!/usr/bin/env node
// 后台巡检 CLI（v4.1 C/E）：探针 → 发现 → 诊断落盘 → 自动衔接修复(白名单+停机线+观察窗口) → 假设请求/积压升级。
// 宿主用 setInterval 以子进程调用（不阻塞事件循环），也可手动跑。只对白名单可逆动作动手，其余只记录。
import { collectProbes } from './probes.mjs'
import { discover, repairOne, readActions } from './self-heal.mjs'
import { diagnoseAll } from './diagnose.mjs'
import { buildBrief, openRequests, requestHypothesis } from './hypothesize.mjs'
import { startObservation, isBlacklisted } from './observe.mjs'
import { traceStats } from './trace.mjs'
import { readCorrections } from './profile.mjs'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

const STOPLINE = 3

function recentFixedCount(id) {
  try { return readActions().filter((a) => a.id === id && a.status === 'fixed').length } catch { return 0 }
}

export function inspect({ request = true, autoRepair = true } = {}) {
  const at = new Date().toISOString()
  const probes = collectProbes()
  const candidates = discover({ probes })
  const diag = diagnoseAll()
  const traces = traceStats(50)
  const repaired = []
  if (autoRepair) {
    const auto = candidates.filter((c) => c.autoFixable && c.fixer && !isBlacklisted(c.id) && recentFixedCount(c.id) < STOPLINE)
    for (const c of auto.slice(0, 3)) {
      try {
        const r = repairOne(c)
        if (r.status === 'fixed') {
          startObservation({ candidateId: c.id, fixer: c.fixer })
          repaired.push(c.id)
        }
      } catch {}
    }
  }
  let req = null
  const backlog = diag.needsMoreEvidence
  if (request && !openRequests().length) {
    const brief = buildBrief({ probes, traceStats: traces, candidates, corrections: readCorrections() })
    req = requestHypothesis({ brief, reason: backlog >= 3 ? 'needs-more-evidence-backlog' : 'inspection' })
  }
  const report = {
    at,
    candidates: candidates.length,
    diagnosed: diag.diagnosed,
    needsMoreEvidence: diag.needsMoreEvidence,
    repaired,
    openRequests: openRequests().length,
    requestId: req?.id ?? null,
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, 'inspect-report.json'), JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('inspect.mjs')) {
  console.log(JSON.stringify(inspect({ autoRepair: process.argv[2] !== '--dry' }), null, 2))
}
