#!/usr/bin/env node
// 外部 fixture 第二意见：独立于自建锚集的固定正反样例，结论冲突即停用该判据（记入疑似误判台账）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allCriteria } from './criteria-dsl.mjs'
import { runProbes } from './failure-pattern-probes.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, 'fixtures', 'external-cases.json')

export function checkExternalFixtures(file = FIXTURE) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const { criteria } = allCriteria()
  const rows = data.cases.map((c) => {
    const crit = criteria.find((x) => x.id === c.probe)
    const got = crit ? crit.run(c.ctx).pass : runProbes([c.probe], c.ctx)[0]?.pass
    const hit = got === c.expectPass
    return { id: c.id, probe: c.probe, expectPass: c.expectPass, got, hit, registered: !!crit }
  })
  const failed = rows.filter((r) => !r.hit)
  return {
    ok: failed.length === 0,
    total: rows.length,
    failed: failed.length,
    rows,
    note: failed.length ? '外部 fixture 与判据冲突：停用冲突判据并进入疑似误判台账' : '外部 fixture 第二意见一致',
  }
}

if (process.argv[1]?.endsWith('fixture-check.mjs')) {
  const r = checkExternalFixtures()
  console.log(JSON.stringify(r, null, 2))
  if (!r.ok) process.exitCode = 2
}
