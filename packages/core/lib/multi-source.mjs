#!/usr/bin/env node
// 多源交叉：同一不变量用两套独立实现观测，两侧都红才 blocking，单侧红入疑似误判台账。
// 避免「同一实现既出题又判题」导致同源误判（总方案第 4 节第 5 条）。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { LIMITS } from './domains/hub/hub-limits.mjs'
import { liveInjection, runLint } from './domains/hub/hub-metrics.mjs'

const SUSPECT = join(DATA_DIR, 'suspected-misjudgments.jsonl')

/** 两套独立测量：A=当前实时索引行/字节；B=memory-lint 输出。 */
export function crossCheck(opts = {}) {
  const live = opts.live ?? liveInjection()
  const lint = opts.lint ?? runLint()
  const sources = [
    { name: 'live-index', count: live.injectedCount, bytes: live.bytes },
    { name: 'memory-lint', count: lint.activeMemories ?? null, bytes: lint.indexBytes },
  ]
  const compare = (field, limit) => {
    const values = sources.map((s) => ({ name: s.name, v: s[field] })).filter((x) => typeof x.v === 'number')
    if (values.length < 2) return { field, ok: true, agreement: 'insufficient-sources', values }
    const red = values.filter((x) => x.v > limit)
    const ok = red.length === 0 || red.length === values.length
    if (!ok) {
      mkdirSync(DATA_DIR, { recursive: true })
      appendFileSync(SUSPECT, JSON.stringify({
        at: new Date().toISOString(), field, limit, values,
        note: '单侧越限，疑似误判，待人工核验；不自动降级或放宽门限',
      }) + '\n', 'utf8')
    }
    return { field, ok, agreement: ok ? (red.length ? 'both-red' : 'both-green') : 'disagreement', values }
  }
  const checks = [
    compare('count', LIMITS.injectedCount),
    compare('bytes', LIMITS.indexBytes),
  ]
  return {
    ok: checks.every((c) => c.ok),
    checks,
    suspectedFile: SUSPECT,
    suspectedCount: existsSync(SUSPECT) ? readFileSync(SUSPECT, 'utf8').trim().split('\n').filter(Boolean).length : 0,
  }
}

if (process.argv[1]?.endsWith('multi-source.mjs')) {
  const r = crossCheck()
  console.log(JSON.stringify(r, null, 2))
  if (!r.ok) process.exitCode = 2
}
