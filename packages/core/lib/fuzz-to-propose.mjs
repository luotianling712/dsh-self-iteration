#!/usr/bin/env node
// 发现入链（S-032）：把 invariant-fuzz 的「期望不符」样本自动交给判据提案流水线——
// 能自动注册新判据就注册；模板搜索全拒则落类别候选队列（不重复登记同一现象）。
// 这样「发现」与「改造」都闭环：样本不是靠人从外部塞进来，而是扰动器跑出来的。
// 用法：node tools/fuzz-to-propose.mjs [--dry-run] [--json]
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readQueue } from './class-candidates.mjs'
import { fuzzJudge } from './invariant-fuzz.mjs'
import { propose } from './propose-criteria.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
const QUEUE = join(WORKSPACE, 'logs', 'class-candidates.jsonl')
const SRC = "if (origin === 'subagent') skip()\n"
// 判据侧需要的「其余维度全部合规」基线：让新判据的判定只受被发现的那个维度影响。
const LEGAL_CTX = {
  offline: true,
  tasks: [],
  space: { kinds: ['new', 'new_once', 'session', 'this_session'], source: { extracted: ['new', 'new_once', 'session'], toolLayer: ['new', 'new_once', 'this_session'] } },
  matrixSrc: "import { inputSpace } from './schedule-space.mjs'\ninputSpace()",
  tools: [],
  gateSrc: 'capturedAt <= after.capturedAt; thresholdsVersion; sourceFingerprint',
  baseline: [],
  registry: [],
  candidates: [],
  sources: [],
  measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 },
}

export function toCriterionSample(m) {
  const s = m.sample ?? {}
  return {
    name: m.name,
    ctx: {
      ...LEGAL_CTX,
      entry: s.entry,
      entryCount: s.entryCount ?? 1,
      favorites: s.favorites ?? [],
      handoffSrc: s.handoffSrc ?? SRC,
    },
  }
}

function stamp() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '')
}

/** 落候选队列：同一现象只登记一次。 */
export function enqueueCandidate(m, reason, dryRun = false, dryRunOffset = 0) {
  const { rows } = readQueue(QUEUE)
  const phenomenon = m.name + '：现有判据判定为' + (m.gotPass ? '放行' : '拦截') + '，期望相反'
  // 去重按样本名（redSamples[0]），不按 phenomenon 文案——措辞不同会让同一现象重复登记。
  if (rows.some((r) => !r._parseError && (r.redSamples?.[0] === m.name || r.phenomenon === phenomenon))) {
    return { ok: true, deduped: true, id: null }
  }
  // dry-run 不写盘，rows 长度不变，用偏移量预演后续序号，避免预告的 id 全都一样。
  const id = 'class-' + stamp() + '-' + (rows.length + 1 + (dryRun ? dryRunOffset : 0))
  const entry = {
    id,
    proposedAt: new Date().toISOString().slice(0, 10),
    source: 'fuzz',
    phenomenon,
    classHypothesis: 'fuzz-' + m.name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().slice(0, 24),
    minimalRepro: 'node tools\\invariant-fuzz.mjs --json 看「发现」段中样本：' + m.name,
    draftInvariant: '（模板搜索未找到可用判据，待补模板或人工书写）：' + reason,
    redSamples: [m.name],
    greenSamples: ['合法任务条目（对照）'],
    status: 'proposed',
    // 存可序列化的样本本体，供 retry-queue 在模板扩容后自动重试（sessionInfo 是函数，不入库）。
    sample: {
      entry: m.sample?.entry ?? null,
      entryCount: m.sample?.entryCount ?? 1,
      favorites: m.sample?.favorites ?? [],
      handoffSrc: m.sample?.handoffSrc ?? null,
    },
  }
  if (!dryRun) appendFileSync(QUEUE, JSON.stringify(entry) + '\n', 'utf8')
  return { ok: true, deduped: false, id }
}

/** 处理全部期望不符样本。 */
export function processDiscoveries(opts = {}) {
  const fz = opts.fuzz ?? fuzzJudge()
  const results = []
  let simOffset = 0
  for (const m of fz.mismatches) {
    const sample = toCriterionSample(m)
    const p = propose(sample, { register: !opts.dryRun, evidence: 'fuzz-to-propose 自动入链：' + m.name })
    if (p.ok) {
      results.push({ name: m.name, outcome: 'registered', id: p.spec.id, version: p.registryVersion })
      continue
    }
    // 模板搜索全拒：落候选队列，理由取第一次尝试的拒绝原因（可读性最好）。
    const reason = (p.attempts?.[0]?.problems ?? [p.reason]).slice(0, 2).join('；')
    const q = enqueueCandidate(m, reason, opts.dryRun, simOffset++)
    results.push({ name: m.name, outcome: q.deduped ? 'queued-deduped' : 'queued', id: q.id, reason })
  }
  return { ok: true, total: fz.mismatches.length, results, fuzzOk: fz.ok }
}

function main() {
  const asJson = process.argv.includes('--json')
  const dryRun = process.argv.includes('--dry-run')
  const r = processDiscoveries({ dryRun })
  if (asJson) { console.log(JSON.stringify(r, null, 2)); return }
  console.log('发现入链：' + r.total + ' 条期望不符样本' + (dryRun ? '（dry-run，不写盘）' : ''))
  for (const x of r.results) console.log('  ' + (x.outcome === 'registered' ? '✓ 自动注册 ' + x.id + '（v' + x.version + '）' : '· 入候选队列 ' + (x.id ?? '（已存在，跳过）') + ' — ' + x.name))
  if (r.total === 0) console.log('  当前无期望不符样本')
}

if (process.argv[1]?.endsWith('fuzz-to-propose.mjs')) main()
