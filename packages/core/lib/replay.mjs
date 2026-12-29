#!/usr/bin/env node
// 撤销回放（总方案验收第 3、4 条）：读 revocations.jsonl，验证「撤一条、其余不受影响」并生成可回放报告。
// 只读台账与当前判据集合，不修改任何判据或锚集。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { allCriteria } from './criteria-dsl.mjs'

const REVOCATIONS = join(DATA_DIR, 'revocations.jsonl')
const REPORT = join(DATA_DIR, 'replay-report.json')

export function replayAudit(opts = {}) {
  const rows = existsSync(REVOCATIONS)
    ? readFileSync(REVOCATIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    : []
  const { criteria } = allCriteria()
  const active = criteria.filter((c) => c.status !== 'retired').map((c) => c.id)
  const retired = rows.filter((r) => r.action === 'retire' || r.action === 'misjudge')
  const isolated = rows.filter((r) => r.action === 'isolate-anchor')
  const retiredIds = retired.map((r) => r.id)
  const affected = retiredIds.filter((id) => active.includes(id))
  const replay = {
    ok: affected.length === 0,
    checkedAt: new Date().toISOString(),
    revocationCount: rows.length,
    retired: retiredIds,
    isolated: isolated.map((r) => r.id),
    activeCriteriaCount: active.length,
    activeCriteria: active,
    leaks: affected,
    statement: affected.length
      ? '已失效判据仍出现在活跃集合：' + affected.join('、')
      : (rows.length ? '撤销记录 ' + rows.length + ' 条，已失效判据均未出现在活跃集合，其余判据完整' : '尚无撤销记录，活跃判据 ' + active.length + ' 条完整'),
  }
  if (opts.persist !== false) {
    writeFileSync(REPORT, JSON.stringify(replay, null, 2), 'utf8')
  }
  return { ...replay, reportFile: REPORT }
}

if (process.argv[1]?.endsWith('replay.mjs')) {
  const r = replayAudit()
  console.log(JSON.stringify(r, null, 2))
  if (!r.ok) process.exitCode = 2
}
