#!/usr/bin/env node
// 队列重试（S-032 配套）：模板扩容后，把候选队列里仍处于 proposed 的样本重新过一遍提案链路。
// 通过则自动注册并把队列条目标记为 adopted；若失败原因是「同 id 判据已存在」则标记 rejected（重复覆盖）；
// 其它失败保持 proposed，附最后一次失败原因（等下一轮模板扩容再试）。
// 用法：node tools/retry-queue.mjs [--dry-run] [--json]
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readQueue } from './class-candidates.mjs'
import { toCriterionSample } from './fuzz-to-propose.mjs'
import { propose } from './propose-criteria.mjs'
import { buildCases } from './invariant-fuzz.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
const QUEUE = join(WORKSPACE, 'logs', 'class-candidates.jsonl')

function clean(r) {
  const { _line, _parseError, _raw, ...rest } = r
  return rest
}

export function retryQueue(opts = {}) {
  const file = opts.file ?? QUEUE
  const { rows } = readQueue(file)
  const updated = rows.filter((r) => !r._parseError).map((r) => ({ ...r }))
  const results = []
  const now = new Date().toISOString()
  // 自愈迁移：早期候选没有 sample 字段，按 redSamples 名称从扰动器用例里重建样本本体。
  const allCases = buildCases()
  for (const r of updated) {
    if (r.status !== 'proposed') continue
    if (!r.sample && Array.isArray(r.redSamples)) {
      const c = allCases.find((x) => x.name === r.redSamples[0])
      if (c) r.sample = { entry: c.entry ?? null, entryCount: c.entryCount ?? 1, favorites: c.favorites ?? [], handoffSrc: c.handoffSrc ?? null }
    }
    if (!r.sample || (!r.sample.entry && r.sample.entryCount === undefined)) {
      results.push({ id: r.id, outcome: 'no-sample', reason: '候选缺少可重放的样本本体' })
      continue
    }
    const sample = toCriterionSample({ name: r.redSamples?.[0] ?? r.id, sample: r.sample })
    const p = propose(sample, { register: !opts.dryRun, evidence: 'retry-queue:' + r.id })
    if (p.ok) {
      r.status = 'adopted'
      r.probeId = p.spec?.id ?? null
      r.adoptedAt = now
      r.spec = p.spec ?? null
      results.push({ id: r.id, outcome: 'adopted', probeId: r.probeId })
      continue
    }
    const reason = ((p.attempts ?? []).flatMap((a) => a.problems ?? []).join('；') || p.reason || '').slice(0, 200)
    r.lastAttemptAt = now
    r.lastAttemptReason = reason
    if (/已被已注册判据覆盖/.test(reason)) {
      r.status = 'rejected'
      r.rejectReason = '已有判据覆盖（' + (p.coveredBy ?? '未知') + '），不重复注册'
      results.push({ id: r.id, outcome: 'rejected', reason: r.rejectReason })
    } else {
      results.push({ id: r.id, outcome: 'still-proposed', reason })
    }
  }
  if (!opts.dryRun && results.length > 0) {
    writeFileSync(file, updated.map((r) => JSON.stringify(clean(r))).join('\n') + '\n', 'utf8')
  }
  return { ok: true, total: results.length, results }
}

function main() {
  const asJson = process.argv.includes('--json')
  const dry = process.argv.includes('--dry-run')
  const r = retryQueue({ dryRun: dry })
  if (asJson) { console.log(JSON.stringify(r, null, 2)); return }
  console.log('队列重试：' + r.total + ' 条待处理' + (dry ? '（dry-run）' : ''))
  for (const x of r.results) console.log('  ' + x.outcome + ' ' + x.id + (x.probeId ? ' → ' + x.probeId : '') + (x.reason ? ' — ' + x.reason.slice(0, 120) : ''))
  if (r.total === 0) console.log('  当前没有 proposed 候选')
}

if (process.argv[1]?.endsWith('retry-queue.mjs')) main()
