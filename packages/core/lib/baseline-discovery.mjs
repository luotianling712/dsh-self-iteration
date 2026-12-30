#!/usr/bin/env node
// 行为基线发现（S-034/S-036）：把「发现」从「人写期望表」换成「偏离正常基线」。
// 基线画像不再只挑 target 结构：target 字段集合 + record 每个标量字段的类型与长度范围，全部由数据决定。
// 新样本偏离基线且未被「判据 ∨ judge 不变量」覆盖 → 候选异常；强偏离才触发（缺字段属弱偏离）。
// 用法：
//   node tools/baseline-discovery.mjs --collect          # 采基线（写 logs/anchors/baseline.json）
//   node tools/baseline-discovery.mjs --scan <样本.json> # 只检测
//   node tools/baseline-discovery.mjs [--dry-run] [--json]  # 用扰动器样本跑一遍并处理
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { allCriteria } from './criteria-dsl.mjs'
import { enqueueCandidate, toCriterionSample } from './fuzz-to-propose.mjs'
import { buildCases } from './invariant-fuzz.mjs'
import { propose } from './propose-criteria.mjs'
import { judgeWeekly } from './weekly-invariant.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

const BASELINE = join(WORKSPACE, 'logs', 'anchors', 'baseline.json')
const SCHED = join(homedir(), '.dsh', 'storages', 'schedule.json')

function readTasks() {
  try {
    const body = JSON.parse(readFileSync(SCHED, 'utf8'))
    return Object.values(body.tables ?? {}).flatMap((t) => Object.values(t ?? {}))
      // entry 结构是 {record, target}：不能只取 record，否则 target 会丢。
      .map((e) => (e?.record ? { record: e.record, target: e.target } : e))
      .filter((x) => x && x.target)
  } catch { return [] }
}

function flatten(obj, prefix = '', out = []) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? prefix + '.' + k : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, p, out)
    else out.push(p)
  }
  return out
}

/** 采集基线：按 target.kind 分组记录 target 字段集合，以及 record 每个标量字段的类型与字符串长度范围。 */
export function collectBaseline() {
  const tasks = readTasks()
  const byKind = {}
  for (const t of tasks) {
    const kind = typeof t.target?.kind === 'string' ? t.target.kind : 'none'
    const b = byKind[kind] ?? { count: 0, targetFields: new Set(), recordStats: {} }
    b.count += 1
    for (const f of flatten({ target: t.target ?? {} })) b.targetFields.add(f)
    for (const [k, v] of Object.entries(t.record ?? {})) {
      if (v === null || typeof v === 'object') continue
      const s = b.recordStats[k] ?? { types: new Set(), min: null, max: null }
      s.types.add(typeof v)
      if (typeof v === 'string') {
        s.min = s.min === null ? v.length : Math.min(s.min, v.length)
        s.max = s.max === null ? v.length : Math.max(s.max, v.length)
      }
      b.recordStats[k] = s
    }
    byKind[kind] = b
  }
  const out = {
    collectedAt: new Date().toISOString(),
    sampleCount: tasks.length,
    source: 'schedule.json 真实任务',
    kinds: Object.fromEntries(Object.entries(byKind).map(([k, b]) => [k, {
      count: b.count,
      targetFields: [...b.targetFields].sort(),
      recordStats: Object.fromEntries(Object.entries(b.recordStats).map(([f, s]) => [f, { types: [...s.types].sort(), min: s.min, max: s.max }])),
    }])),
  }
  mkdirSync(join(WORKSPACE, 'logs', 'anchors'), { recursive: true })
  writeFileSync(BASELINE, JSON.stringify(out, null, 2), 'utf8')
  return out
}

export function loadBaseline(file = BASELINE) {
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** 偏离检测：target 多出字段（强）／缺字段（弱）、record 值类型或长度越出数据画像（强）。 */
export function detectDeviations(sample, baseline) {
  const ctx = sample.ctx ?? sample
  const entry = ctx?.entry
  if (!entry) return []
  const kind = typeof entry?.target?.kind === 'string' ? entry.target.kind : 'none'
  const kinds = baseline?.kinds ?? {}
  const base = kinds[kind]
  if (!base) return [{ type: 'unknown-kind', severity: 'strong', detail: 'kind=' + kind + ' 不在基线形态集合（基线：' + Object.keys(kinds).join('/') + '）' }]
  const dev = []
  const targetFields = base.targetFields ?? []
  const actual = flatten({ target: entry.target ?? {} })
  for (const f of actual) {
    if (!targetFields.includes(f)) dev.push({ type: 'extra-field', field: f, severity: 'strong', detail: f + ' 未出现在基线 kind=' + kind + ' 的 target 字段集合' })
  }
  for (const f of targetFields) {
    if (!actual.includes(f)) dev.push({ type: 'missing-field', field: f, severity: 'weak', detail: f + ' 缺失（基线 kind=' + kind + ' 有该字段）' })
  }
  // record 值分布：只检查基线画像里出现过的字段，没出现过的（合成样本专有）不构成偏离依据。
  const stats = base.recordStats ?? {}
  for (const [k, v] of Object.entries(entry.record ?? {})) {
    if (v === null || typeof v === 'object') continue
    const s = stats[k]
    if (!s) continue
    if (Array.isArray(s.types) && s.types.length && !s.types.includes(typeof v)) {
      dev.push({ type: 'type-mismatch', field: 'record.' + k, severity: 'strong', detail: 'record.' + k + ' 类型 ' + typeof v + ' 不在基线 ' + s.types.join('/') })
      continue
    }
    if (typeof v === 'string' && Number.isFinite(s.min) && Number.isFinite(s.max) && (v.length < s.min || v.length > s.max)) {
      dev.push({ type: 'length-outlier', field: 'record.' + k, severity: 'strong', detail: 'record.' + k + ' 长度 ' + v.length + ' 越出基线 ' + s.min + '~' + s.max })
    }
  }
  return dev
}

/** 对样本集跑检测并处理：基线内 → 跳过；已覆盖（判据 ∨ judge）→ 跳过；强偏离且未覆盖 → propose（注册或落队列）。 */
export function scanSamples(samples, opts = {}) {
  const baseline = opts.baseline ?? loadBaseline()
  if (!baseline) return { ok: false, error: '基线缺失（先跑 --collect）', total: 0, results: [] }
  const results = []
  for (const s of samples) {
    const dev = detectDeviations(s, baseline)
    const strong = dev.filter((d) => d.severity === 'strong')
    if (strong.length === 0) { results.push({ name: s.name, outcome: 'baseline-ok', deviations: dev }); continue }
    const ctx = s.ctx ?? s
    // 覆盖 = 判据集合 ∨ judge 不变量。形态类样本的拦截发生在 judge 里，只看探测器会误判成「未覆盖」。
    const judgeBlocked = !!ctx?.entry && (() => {
      const v = judgeWeekly({
        entry: ctx.entry,
        entryCount: ctx.entryCount ?? 1,
        favorites: ctx.favorites ?? [],
        handoffSrc: ctx.handoffSrc ?? '',
        sessionInfo: () => ({ exists: false, birthMs: Number.NaN }),
      })
      return !v.checks.every((c) => c.ok)
    })()
    const covered = judgeBlocked || allCriteria().criteria.some((c) => !c.run(ctx).pass)
    if (covered) { results.push({ name: s.name, outcome: 'covered', deviations: strong }); continue }
    if (opts.dryRun) { results.push({ name: s.name, outcome: 'would-propose', deviations: strong }); continue }
    const p = propose({ name: s.name, ctx }, { register: true, evidence: 'baseline-discovery:' + s.name })
    if (p.ok) {
      results.push({ name: s.name, outcome: 'registered', id: p.spec.id, version: p.registryVersion, deviations: strong })
      continue
    }
    const reason = (p.attempts?.[0]?.problems ?? [p.reason]).join('；').slice(0, 160)
    const q = enqueueCandidate({ name: s.name, gotPass: true, sample: { entry: ctx?.entry ?? null, entryCount: ctx?.entryCount ?? 1, favorites: [], handoffSrc: null } }, reason)
    results.push({ name: s.name, outcome: q.deduped ? 'queued-deduped' : 'queued', id: q.id, deviations: strong })
  }
  return { ok: true, total: samples.length, results, baseline: { collectedAt: baseline.collectedAt, sampleCount: baseline.sampleCount, kinds: Object.keys(baseline.kinds).length } }
}

/** 扰动器样本转判据样本，供默认扫描用。 */
export function fuzzSamples() {
  return buildCases().map((c) => toCriterionSample({ name: c.name, sample: { entry: c.entry, entryCount: c.entryCount ?? 1, favorites: c.favorites ?? [], handoffSrc: c.handoffSrc ?? null } }))
}

/** 内置样本：new 形态携带 sessionId（配置漂移）。 */
export const DRIFT_SAMPLE = {
  name: 'new 形态携带 sessionId（配置漂移）',
  ctx: {
    offline: true,
    entry: { record: { title: '每周自巡检记忆中枢', createdAt: '2026-12-26T15:39:53.319Z' }, target: { kind: 'new', create: { cwd: WORKSPACE, agentPreset: 'cordis' }, sessionId: 'session-drift-x' } },
    entryCount: 1, favorites: [], handoffSrc: "if (origin === 'subagent') skip()\n",
    tasks: [],
    space: { kinds: ['new', 'new_once', 'session', 'this_session'], source: { extracted: ['new', 'new_once', 'session'], toolLayer: ['new', 'new_once', 'this_session'] } },
    matrixSrc: "import { inputSpace } from './domains/dsh/schedule-space.mjs'\ninputSpace()",
    tools: [], gateSrc: 'capturedAt <= after.capturedAt; thresholdsVersion; sourceFingerprint', baseline: [],
    registry: [], candidates: [], sources: [],
    measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 },
  },
}

/** 内置样本：任务 prompt 为空串（数据分布偏离：基线 prompt 长度有下限，空串越界）。 */
export const EMPTY_PROMPT_SAMPLE = {
  name: '任务 prompt 为空串',
  ctx: {
    ...DRIFT_SAMPLE.ctx,
    entry: { record: { title: '每周自巡检记忆中枢', prompt: '', createdAt: '2026-12-26T15:39:53.319Z' }, target: { kind: 'new', create: { cwd: WORKSPACE, agentPreset: 'cordis' } } },
  },
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const dryRun = args.includes('--dry-run')
  let out
  if (args.includes('--collect')) out = { action: 'collect', ...collectBaseline() }
  else if (args.includes('--scan')) {
    const p = args[args.indexOf('--scan') + 1]
    const sample = JSON.parse(readFileSync(p, 'utf8'))
    const baseline = loadBaseline()
    out = { action: 'scan', sample: sample.name ?? null, deviations: detectDeviations(sample, baseline), baselineMissing: !baseline }
  } else {
    out = { action: 'scan', ...scanSamples(fuzzSamples(), { dryRun }) }
  }
  if (asJson) { console.log(JSON.stringify(out, null, 2)); return }
  if (out.action === 'collect') console.log('基线已采集：' + out.sampleCount + ' 个真实任务，形态 ' + Object.keys(out.kinds).join('/'))
  else if (out.action === 'scan' && out.sample) {
    console.log('样本 ' + (out.sample ?? '') + '：偏离 ' + out.deviations.length + ' 项')
    for (const d of out.deviations) console.log('  ! [' + d.severity + '] ' + d.detail)
    if (out.baselineMissing) console.log('  （基线缺失，先跑 --collect）')
  } else {
    const reg = out.results.filter((r) => r.outcome === 'registered').length
    const queued = out.results.filter((r) => r.outcome.startsWith('queued')).length
    const covered = out.results.filter((r) => r.outcome === 'covered').length
    console.log('基线发现：' + out.total + ' 个样本 → 基线内 ' + (out.total - reg - queued - covered) + '、已覆盖 ' + covered + '、自动注册 ' + reg + '、入队 ' + queued)
  }
}

if (process.argv[1]?.endsWith('baseline-discovery.mjs')) main()
