#!/usr/bin/env node
// 周复核（口径已定 2026-12-31）：按台账算三条达成判据进度，并给出退役建议。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const WEEKLY_REPORT = join(DATA_DIR, 'weekly-review.json')

const rows = (f) => { try { return readFileSync(join(DATA_DIR, f), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

export function weeklyReview({ now = Date.now() } = {}) {
  const actions = rows('actions.jsonl')
  const checks = rows('checks.jsonl')
  const evaluations = rows('evaluations.jsonl')
  const hypotheses = rows('hypotheses.jsonl')
  const requests = rows('requests.jsonl')
  const fixed = actions.filter((a) => a.status === 'fixed')
  const domains = new Set(fixed.map((a) => a.kind ?? 'unknown'))
  // 「修后有可复跑检查」= 台账中存在已通过的检查（检查挂的是假设，不绑 action id）。
  const passingChecks = checks.filter((c) => c.lastOk === true)
  const met = evaluations.filter((e) => e.status === 'met').length
  const lastSevenDays = (list) => list.filter((r) => Date.parse(r.at ?? '') >= now - 7 * 86400000).length
  const recentCandidates = lastSevenDays(hypotheses) + lastSevenDays(requests)
  const recentFixed = lastSevenDays(fixed)
  const retire = recentCandidates === 0 && recentFixed === 0
  const report = {
    at: new Date(now).toISOString(),
    criteria1: { fixed: fixed.length, passingChecks: passingChecks.length, met: fixed.length > 0 && passingChecks.length > 0 },
    criteria2: { registered: evaluations.length, met },
    criteria3: { domainsWithFix: [...domains], count: domains.size, met: domains.size >= 3 },
    retire: { suggested: retire, recentCandidates, recentFixed, reason: retire ? '近 7 天无新候选且无修复' : '' },
    totals: { actions: actions.length, checks: checks.length, hypotheses: hypotheses.length, requests: requests.length },
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(WEEKLY_REPORT, JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('weekly-review.mjs')) console.log(JSON.stringify(weeklyReview(), null, 2))
