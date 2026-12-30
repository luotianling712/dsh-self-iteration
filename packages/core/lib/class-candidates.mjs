#!/usr/bin/env node
// 类别候选队列（S-027 最后一块的机制部分）：新失败模式候选的唯一登记处，以及从「候选」到「进注册表」的闸门。
// 队列文件：logs/class-candidates.jsonl（逐行一个 JSON 对象；文件为空或不存在 = 当前无候选）。
// 每条字段：
//   id            候选标识（class-YYYYMMDD-序号）
//   proposedAt    提出日期（YYYY-MM-DD）
//   source        提出者：user | model | weekly-inspection
//   phenomenon    现象与证据（不是结论）
//   classHypothesis 新类别假设（不在现有 CATEGORIES 内）
//   minimalRepro  最小复现步骤
//   draftInvariant 拟用判据的机制级陈述（≥10 字）
//   redSamples    应红样本（字符串数组，非空）
//   greenSamples  应绿对照（字符串数组，非空）
//   status        proposed | judged | adopted | rejected
//   probeId       adopted 时必填：登记后的探测器 id
//   rejectReason  rejected 时必填
// 闸门（adopted 的前置条件，缺一不可）：
//   ①探测器已在 PATTERNS 注册；②probe-selftest 里该探测器有 ≥1 条应红用例与 ≥1 条应绿对照；
//   ③registry-meta 六张注册表一致（由自检项保证，这里只复核 probeId 存在）。
// 用法：
//   node tools/class-candidates.mjs                 # 校验队列格式，列出待闸门候选
//   node tools/class-candidates.mjs --gate <id>     # 只验某条候选能否 adopted
//   node tools/class-candidates.mjs --json
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CATEGORIES } from './check-registry.mjs'
import { PATTERNS } from './failure-pattern-probes.mjs'
import { allCriteria } from './criteria-dsl.mjs'
import { CORE_LIB, WORKSPACE } from './domains/hub/hub-metrics.mjs'

const QUEUE = join(WORKSPACE, 'logs', 'class-candidates.jsonl')
const SELFTEST = join(CORE_LIB, 'probe-selftest.mjs')
const STATUSES = new Set(['proposed', 'judged', 'adopted', 'rejected'])
const REQUIRED = ['id', 'proposedAt', 'source', 'phenomenon', 'classHypothesis', 'minimalRepro', 'draftInvariant', 'redSamples', 'greenSamples', 'status']

export function readQueue(file = QUEUE) {
  if (!existsSync(file)) return { rows: [], raw: '' }
  const raw = readFileSync(file, 'utf8').trim()
  const rows = raw ? raw.split(/\r?\n/).filter(Boolean).map((line, i) => {
    try { return { ...JSON.parse(line), _line: i + 1 } } catch { return { _line: i + 1, _parseError: true, _raw: line.slice(0, 80) } }
  }) : []
  return { rows, raw }
}

/** 探测器在合成回验里的正反样本数量（基础七类 + 注册判据，两处都算）。adopted 必须有区分度，否则等于没加判据。 */
function selftestCoverage(file = SELFTEST) {
  const dir = existsSync(file) ? file : join(CORE_LIB, 'probe-selftest.mjs')
  const src = existsSync(dir) ? readFileSync(dir, 'utf8') : ''
  const files = [src]
  try {
    for (const f of readdirSync(join(WORKSPACE, 'tools')).filter((x) => x.includes('selftest') && x.endsWith('.mjs'))) {
      files.push(readFileSync(join(WORKSPACE, 'tools', f), 'utf8'))
    }
  } catch {}
  const map = new Map()
  for (const text of files) {
    for (const m of text.matchAll(/probe: '([A-Za-z0-9_-]+)', expectPass: (true|false)/g)) {
      const entry = map.get(m[1]) ?? { red: 0, green: 0 }
      if (m[2] === 'false') entry.red += 1
      else entry.green += 1
      map.set(m[1], entry)
    }
  }
  return map
}

export function gateCandidate(c, deps = {}) {
  // 「已注册」= 基础探测器 ∪ 自动注册的判据（注册表为空时就是 PATTERNS）。
  const patterns = deps.patterns ?? (() => {
    try { return allCriteria().criteria } catch { return PATTERNS }
  })()
  const coverage = deps.coverage ?? selftestCoverage(deps.selftestFile)
  const problems = []
  if (!c || c._parseError) return { ok: false, problems: ['候选行不是合法 JSON（第 ' + (c?._line ?? '?') + ' 行）'] }
  for (const k of REQUIRED) {
    if (c[k] === undefined || c[k] === null || (typeof c[k] === 'string' && !c[k].trim())) problems.push('缺字段 ' + k)
  }
  if (Array.isArray(c.redSamples) && c.redSamples.length === 0) problems.push('redSamples 为空（没有能红的样本就无法证明判据有效）')
  if (Array.isArray(c.greenSamples) && c.greenSamples.length === 0) problems.push('greenSamples 为空（没有对照组无法证明不误拦）')
  if (typeof c.draftInvariant === 'string' && c.draftInvariant.trim().length < 10) problems.push('draftInvariant 过短（≥10 字，机制级陈述）')
  if (c.classHypothesis && CATEGORIES.includes(c.classHypothesis)) problems.push('classHypothesis 是既有类别（新类别候选才入此队列）')
  if (c.status && !STATUSES.has(c.status)) problems.push('status 非法：' + c.status)
  if (c.status === 'rejected' && !String(c.rejectReason ?? '').trim()) problems.push('rejected 必须写 rejectReason')
  if (c.status === 'adopted') {
    if (!c.probeId) problems.push('adopted 缺 probeId')
    else if (!patterns.some((p) => p.id === c.probeId)) problems.push('探测器未注册：' + c.probeId)
    else {
      const cov = coverage.get(c.probeId) ?? { red: 0, green: 0 }
      if (cov.red === 0) problems.push('probe-selftest 缺该探测器的应红用例')
      if (cov.green === 0) problems.push('probe-selftest 缺该探测器的应绿对照')
    }
  }
  return { ok: problems.length === 0, problems, coverage: c.probeId ? (coverage.get(c.probeId) ?? { red: 0, green: 0 }) : null }
}

export function validateQueue(file = QUEUE) {
  const { rows } = readQueue(file)
  const results = rows.map((c) => ({ id: c.id ?? ('第' + c._line + '行'), status: c.status ?? 'unknown', ...gateCandidate(c) }))
  const adoptedButFailing = results.filter((r) => r.status === 'adopted' && !r.ok)
  const ids = new Set()
  const dupIds = []
  for (const r of results) {
    if (ids.has(r.id)) dupIds.push(r.id)
    ids.add(r.id)
  }
  return {
    // 格式不合格的候选（无论状态）都算红；「未 adopted」不是问题，待闸门是正常状态。
    ok: results.every((r) => r.ok) && dupIds.length === 0,
    total: results.length,
    pending: results.filter((r) => r.status === 'proposed' || r.status === 'judged').length,
    adopted: results.filter((r) => r.status === 'adopted').length,
    rejected: results.filter((r) => r.status === 'rejected').length,
    adoptedButFailing,
    dupIds,
    results,
  }
}

function main() {
  const asJson = process.argv.includes('--json')
  const gateIdx = process.argv.indexOf('--gate')
  const { rows } = readQueue()
  let out
  if (gateIdx >= 0) {
    const id = process.argv[gateIdx + 1]
    const c = rows.find((x) => x.id === id)
    out = c ? { id, ...gateCandidate(c) } : { id, ok: false, problems: ['队列里没有该候选：' + id] }
  } else out = validateQueue()
  if (asJson) console.log(JSON.stringify(out, null, 2))
  else if (gateIdx >= 0) {
    console.log('候选 ' + out.id + '：' + (out.ok ? '满足 adopted 前置条件 ✓' : '不满足 ✗'))
    for (const p of out.problems) console.log('  ✗ ' + p)
    if (out.coverage) console.log('（合成样本：应红 ' + out.coverage.red + ' / 应绿 ' + out.coverage.green + '）')
  } else {
    console.log('类别候选队列：' + out.total + ' 条（待闸门 ' + out.pending + '、已采纳 ' + out.adopted + '、已否决 ' + out.rejected + '）'
      + (rows.length === 0 ? '——队列为空，当前没有新类别候选' : ''))
    for (const r of out.results) if (!r.ok) console.log('  ✗ ' + r.id + '：' + r.problems.join('；'))
    if (out.dupIds.length) console.log('  ✗ 重复 id：' + out.dupIds.join('、'))
  }
  if (!out.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('class-candidates.mjs')) main()
