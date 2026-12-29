#!/usr/bin/env node
// 锚集门（S-030 必要件 2）：判据的正确性由外部锚集判定，不由判据自己判定。
// 锚集 = 冻结的历史样本（来自 probe-selftest 22 例），含输入与期望判定；manifest 记录 sha256，改锚即门红。
// 闸门规则（注册一条新判据必须同时满足）：
//   ①候选在它自己声明的 redSamples 上全红（有效）；
//   ②对锚集所有 expectPass=true 的样本，基础判据 ∧ 候选 必须仍为绿（不得误拦历史合法行为）；
//   ③对锚集所有 expectPass=false 的样本，基础判据 ∨ 候选 必须仍为红（不得破坏历史拦截）；
//   ④候选 id 不得与任何既有判据重复（因此「覆盖/放宽基础判据」在机制上不可能，只能用新 id 追加新判据）；
//   ⑤锚集 manifest hash 与当前文件一致（防通过改锚自我豁免）。
// 用法：
//   node tools/anchor-gate.mjs --freeze            # 冻结锚集（写 jsonl + manifest）
//   node tools/anchor-gate.mjs --audit             # 全量审核：锚期望 vs 全部判据 AND
//   node tools/anchor-gate.mjs --verify <spec.json># 只验一条候选
//   node tools/anchor-gate.mjs --register <spec.json> --red <samples.json> [--evidence <text>]
//   node tools/anchor-gate.mjs --rollback <version># 回滚注册表到某版本快照
//   node tools/anchor-gate.mjs --show
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CASES } from './probe-selftest.mjs'
import { allCriteria, compileSpec } from './criteria-dsl.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
import { ANCHOR_DIR as DIR, REGISTRY_PATH as REGISTRY } from './data-dir.mjs'
const ANCHORS = join(DIR, 'probe-anchors.jsonl')
const MANIFEST = join(DIR, 'manifest.json')
const AUDIT = join(DIR, 'audit.jsonl')
const RESUME = join(DIR, 'registration-resume.json')
const STOP = join(DIR, 'stop-line.json')

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}
function ensureDir() {
  mkdirSync(DIR, { recursive: true })
}
function today() {
  return new Date().toISOString().slice(0, 10)
}
function readResume() {
  try { return JSON.parse(readFileSync(RESUME, 'utf8')) } catch { return null }
}

/** 人工确认后的停机线恢复：给当日一个注册额度，用完为止。 */
export function resumeRegistration(allowance = 3) {
  ensureDir()
  writeFileSync(RESUME, JSON.stringify({ date: today(), allowance, resumedAt: new Date().toISOString() }), 'utf8')
  return { ok: true, date: today(), allowance }
}

export function readAnchors() {
  if (!existsSync(ANCHORS)) return { rows: [], text: '', manifest: null }
  const text = readFileSync(ANCHORS, 'utf8')
  const rows = text.split(/\r?\n/).filter(Boolean).map((line, i) => {
    try { return { ...JSON.parse(line), _line: i + 1 } } catch { return { _line: i + 1, _parseError: true } }
  })
  const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : null
  return { rows, text, manifest }
}

/** 冻结锚集：从 probe-selftest 的 CASES 导出为 JSON（ctx 已可序列化）。 */
export function freezeAnchors(extra = []) {
  ensureDir()
  const rows = CASES.map((c) => ({ probe: c.probe, name: c.name, ctx: c.ctx ?? {}, expectPass: !!c.expectPass }))
  // 补一条「合法任务条目」绿样本：selftest 的应绿用例都不带 entry，导致针对任务条目的新判据没有「不误拦」对照。
  // 它必须让七类基础判据全放行，否则锚期望本身就自相矛盾。
  rows.push({
    probe: 'control',
    name: '对照：合法任务条目（不得误拦）',
    expectPass: true,
    ctx: {
      offline: true,
      entry: {
        record: { title: '每周自巡检记忆中枢', createdAt: '2026-12-26T15:39:53.319Z' },
        target: { kind: 'new', create: { cwd: WORKSPACE } },
      },
      entryCount: 1,
      favorites: [],
      handoffSrc: "if (origin === 'subagent') skip()\n",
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
    },
  })
  // 真实发现样本回填（S-032 配套）：每条须含 name/ctx/expectPass，直接并入锚集。
  for (const e of extra) {
    if (!e || typeof e.name !== 'string' || !e.ctx) throw new Error('extra 锚样本格式非法：需要 {name, ctx, expectPass}')
    rows.push({ probe: 'real', name: e.name, ctx: e.ctx, expectPass: !!e.expectPass })
  }
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(ANCHORS, text, 'utf8')
  const manifest = {
    frozenAt: new Date().toISOString(),
    count: rows.length,
    sha256: sha256(text),
    source: 'tools/probe-selftest.mjs CASES' + (extra.length ? ' + ' + extra.length + ' 条真实样本' : ''),
    red: rows.filter((r) => !r.expectPass).length,
    green: rows.filter((r) => r.expectPass).length,
  }
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf8')
  return manifest
}

function anchorIntact() {
  const { text, manifest, rows } = readAnchors()
  if (!manifest) return { ok: false, problems: ['锚集 manifest 缺失（先 --freeze）'], rows: [] }
  const problems = []
  if (sha256(text) !== manifest.sha256) problems.push('锚集内容与 manifest hash 不一致（锚被改动，拒绝验证）')
  if (rows.length !== manifest.count) problems.push('锚集条数 ' + rows.length + ' != manifest ' + manifest.count)
  return { ok: problems.length === 0, problems, rows, manifest }
}

function every(criteria, ctx) {
  return criteria.every((c) => c.run(ctx).pass)
}
function any(criteria, ctx) {
  return criteria.some((c) => !c.run(ctx).pass)
}

/** 双向验证一条候选。 */
export function verifyCandidate(spec, redSamples = [], opts = {}) {
  const problems = []
  const intact = anchorIntact()
  if (!intact.ok) return { ok: false, problems: intact.problems.concat(['锚集不可用，拒绝验证']), details: {} }
  const all = opts.all ?? allCriteria()
  // 「其它判据」= 除候选以外的全部（含已注册判据）。真实发现样本可能依赖已有注册判据才能被拦，
  // 只看 builtin 会把「依赖注册判据的拦截」误判成「破坏历史拦截」。
  const base = all.criteria.filter((c) => c.source === 'builtin')
  let candidate
  try { candidate = compileSpec(spec) } catch (err) { return { ok: false, problems: [String(err.message ?? err)], details: {} } }
  const others = all.criteria.filter((c) => c.id !== candidate.id)
  if (all.criteria.some((c) => c.id === candidate.id)) problems.push('判据 id 与既有判据重复：' + candidate.id + '（只能追加新判据，不能覆盖/放宽既有）')

  // ① 候选对自己声明的红样本必须全红
  for (const s of redSamples) if (candidate.run(s.ctx ?? s).pass) problems.push('候选在声明的新样本上放行（无效）：' + (s.name ?? ''))
  // ② 锚集绿样本：基础 ∧ 候选 必须绿
  let greenChecked = 0
  for (const a of intact.rows.filter((r) => r.expectPass)) {
    greenChecked += 1
    if (!every(others, a.ctx) || !candidate.run(a.ctx).pass) problems.push('误拦历史合法样本：' + a.name)
  }
  // ③ 锚集红样本：基础 ∨ 候选 必须红
  let redChecked = 0
  for (const a of intact.rows.filter((r) => !r.expectPass)) {
    redChecked += 1
    if (!any(others, a.ctx) && candidate.run(a.ctx).pass) problems.push('破坏历史拦截：' + a.name)
  }
  // ④ 覆盖率：候选必须至少在一个「基础判据全放行」的新样本上拦截，否则它没带来新覆盖
  const covered = redSamples.filter((s) => every(others, s.ctx ?? s) && !candidate.run(s.ctx ?? s).pass).length
  if (redSamples.length > 0 && covered === 0) problems.push('候选没有覆盖任何「基础判据原本放行」的样本（无新增覆盖）')

  return {
    ok: problems.length === 0,
    problems,
    details: { id: candidate.id, template: candidate.template, greenChecked, redChecked, covered, anchorHash: intact.manifest.sha256 },
  }
}

export function registerCandidate(spec, redSamples, evidence = '') {
  const v = verifyCandidate(spec, redSamples)
  if (!v.ok) return { ok: false, problems: v.problems }
  const reg = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : { version: 0, entries: [] }
  // 停机条件（S-032 配套）：自动注册不能无限加速。同日 3 条或同模板 2 条即暂停，要求人看一次。
  const todayKey = today()
  const todayCount = (reg.entries ?? []).filter((e) => String(e.registeredAt ?? '').slice(0, 10) === todayKey).length
  if (todayCount >= 3) {
    const rs = readResume()
    if (rs && rs.date === todayKey && (rs.allowance ?? 0) > 0) {
      writeFileSync(RESUME, JSON.stringify({ ...rs, allowance: rs.allowance - 1 }), 'utf8')
    } else {
      writeFileSync(STOP, JSON.stringify({ date: todayKey, reason: '今日注册数达到 ' + todayCount + ' 条', spec: { id: spec.id, template: spec.template }, at: new Date().toISOString() }, null, 2), 'utf8')
      return { ok: false, problems: ['自动注册停机线：今日已注册 ' + todayCount + ' 条判据，暂停并等待人工确认（`--resume-registration` 可恢复当日额度）'] }
    }
  }
  const sameTpl = (reg.entries ?? []).filter((e) => (e.spec?.template ?? '') === (spec?.template ?? '')).length
  if (sameTpl >= 2) {
    writeFileSync(STOP, JSON.stringify({ date: todayKey, reason: '同模板注册数达到 ' + sameTpl + ' 条（' + (spec?.template ?? 'none') + '）', spec: { id: spec.id, template: spec.template }, at: new Date().toISOString() }, null, 2), 'utf8')
    return { ok: false, problems: ['自动注册停机线：同一模板（' + (spec?.template ?? 'none') + '）已注册 ' + sameTpl + ' 条，暂停并等待人工确认'] }
  }
  ensureDir()
  const nextVersion = (reg.version ?? 0) + 1
  // 版本快照：回滚的起点；注册前先落盘旧版。
  writeFileSync(join(DIR, 'criteria-registry-v' + (reg.version ?? 0) + '.json'), JSON.stringify(reg, null, 2), 'utf8')
  const next = {
    version: nextVersion,
    updatedAt: new Date().toISOString(),
    entries: [...reg.entries, { spec, registeredAt: new Date().toISOString(), evidence: { note: evidence, ...v.details } }],
  }
  writeFileSync(REGISTRY, JSON.stringify(next, null, 2), 'utf8')
  writeFileSync(AUDIT, JSON.stringify({ at: Date.now(), action: 'register', version: nextVersion, spec, evidence }) + '\n', { flag: 'a' })
  return { ok: true, version: nextVersion, details: v.details }
}

export function rollback(version) {
  const snap = join(DIR, 'criteria-registry-v' + version + '.json')
  if (!existsSync(snap)) return { ok: false, problems: ['没有该版本快照：' + snap] }
  copyFileSync(snap, REGISTRY)
  writeFileSync(AUDIT, JSON.stringify({ at: Date.now(), action: 'rollback', to: version }) + '\n', { flag: 'a' })
  return { ok: true, to: version }
}

/** 单条回滚：只撤指定判据，其余保留（整表回滚会把当天所有新判据一起丢掉）。 */
export function rollbackEntry(id) {
  const reg = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : { version: 0, entries: [] }
  if (!reg.entries?.some((e) => e.spec?.id === id)) return { ok: false, problems: ['注册表里没有该判据：' + id] }
  ensureDir()
  writeFileSync(join(DIR, 'criteria-registry-v' + reg.version + '.json'), JSON.stringify(reg, null, 2), 'utf8')
  const next = { version: (reg.version ?? 0) + 1, updatedAt: new Date().toISOString(), entries: reg.entries.filter((e) => e.spec?.id !== id) }
  writeFileSync(REGISTRY, JSON.stringify(next, null, 2), 'utf8')
  writeFileSync(AUDIT, JSON.stringify({ at: Date.now(), action: 'rollback-entry', id, version: next.version }) + '\n', { flag: 'a' })
  return { ok: true, version: next.version, removed: id, remaining: next.entries.length }
}

/** 判据失效（sunset）：标记 retired，不删除；allCriteria 会过滤掉 retired 条目。 */
export function retire(id, reason = '') {
  const reg = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : { version: 0, entries: [] }
  const e = reg.entries?.find((x) => x.spec?.id === id)
  if (!e) return { ok: false, problems: ['注册表里没有该判据：' + id] }
  if (e.status === 'retired') return { ok: true, id, already: true }
  ensureDir()
  writeFileSync(join(DIR, 'criteria-registry-v' + reg.version + '.json'), JSON.stringify(reg, null, 2), 'utf8')
  e.status = 'retired'
  e.retiredAt = new Date().toISOString()
  e.retiredReason = reason
  const next = { ...reg, version: (reg.version ?? 0) + 1, updatedAt: new Date().toISOString() }
  writeFileSync(REGISTRY, JSON.stringify(next, null, 2), 'utf8')
  writeFileSync(join(DIR, 'retire.jsonl'), JSON.stringify({ at: Date.now(), id, reason }) + '\n', { flag: 'a' })
  return { ok: true, version: next.version, retired: id }
}

/** 误判台账：同一条判据连续 2 次 false-positive 自动失效。 */
export function recordMisjudgment(id, kind = 'false-positive', note = '') {
  const f = join(DIR, 'misjudgments.jsonl')
  writeFileSync(f, JSON.stringify({ at: Date.now(), id, kind, note }) + '\n', { flag: 'a' })
  let count = 0
  try {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const r = JSON.parse(line)
        if (r.id === id && r.kind === 'false-positive') count++
      } catch {}
    }
  } catch {}
  if (count >= 2) return { ...retire(id, '连续 2 次误判自动失效'), falsePositiveCount: count }
  return { ok: true, id, kind, falsePositiveCount: count }
}

/** 全量审核：锚期望 vs 全部判据 AND。 */
export function auditAnchors() {
  const intact = anchorIntact()
  if (!intact.ok) return { ok: false, problems: intact.problems }
  const all = allCriteria()
  const rows = intact.rows.map((a) => {
    const pass = every(all.criteria, a.ctx)
    return { name: a.name, probe: a.probe, expectPass: a.expectPass, gotPass: pass, hit: pass === a.expectPass }
  })
  const bad = rows.filter((r) => !r.hit)
  return { ok: bad.length === 0 && all.version >= 0, total: rows.length, bad, rows, criteriaCount: all.criteria.length, registryVersion: all.version, anchorHash: intact.manifest.sha256 }
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined }
  let out
  if (args.includes('--resume-registration')) {
    const allowance = Number(val('--resume-registration')) || 3
    out = { action: 'resume-registration', ...resumeRegistration(allowance) }
  } else if (args.includes('--freeze')) {
    const extraP = val('--extra')
    const extra = extraP
      ? readFileSync(extraP, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      : []
    out = { action: 'freeze', ok: true, ...freezeAnchors(extra) }
  }
  else if (args.includes('--audit')) out = { action: 'audit', ...auditAnchors() }
  else if (args.includes('--show')) {
    const intact = anchorIntact()
    out = { action: 'show', ok: intact.ok, problems: intact.problems, manifest: intact.manifest ?? null,
      criteria: allCriteria().criteria.map((c) => ({ id: c.id, source: c.source, template: c.template ?? null })) }
  } else if (args.includes('--verify')) {
    const p = val('--verify')
    const spec = JSON.parse(readFileSync(p, 'utf8'))
    const redP = val('--red')
    const red = redP ? JSON.parse(readFileSync(redP, 'utf8')) : []
    out = { action: 'verify', ...verifyCandidate(spec, red) }
  } else if (args.includes('--register')) {
    const p = val('--register')
    const spec = JSON.parse(readFileSync(p, 'utf8'))
    const redP = val('--red')
    const red = redP ? JSON.parse(readFileSync(redP, 'utf8')) : []
    out = { action: 'register', ...registerCandidate(spec, red, val('--evidence') ?? '') }
  } else if (args.includes('--rollback')) {
    out = { action: 'rollback', ...rollback(Number(val('--rollback'))) }
  } else if (args.includes('--rollback-entry')) {
    out = { action: 'rollback-entry', ...rollbackEntry(val('--rollback-entry')) }
  } else if (args.includes('--retire')) {
    out = { action: 'retire', ...retire(val('--retire'), val('--reason') ?? '') }
  } else if (args.includes('--misjudge')) {
    out = { action: 'misjudge', ...recordMisjudgment(val('--misjudge'), val('--kind') ?? 'false-positive', val('--note') ?? '') }
  } else {
    console.error('用法：--freeze | --audit | --show | --verify <spec> [--red <samples>] | --register <spec> --red <samples> | --rollback <version>')
    process.exit(1)
  }
  if (asJson) console.log(JSON.stringify(out, null, 2))
  else {
    console.log('锚集门 ' + out.action + '：' + (out.ok ? '通过 ✓' : '不通过 ✗'))
    for (const p of out.problems ?? []) console.log('  ✗ ' + p)
    if (out.details) console.log('  ' + JSON.stringify(out.details))
    if (out.bad?.length) for (const b of out.bad) console.log('  ✗ ' + b.name + '（期望' + (b.expectPass ? '绿' : '红') + '，实际' + (b.gotPass ? '绿' : '红') + '）')
    if (out.action === 'freeze') console.log('  ' + out.count + ' 条（红 ' + out.red + ' / 绿 ' + out.green + '），hash ' + out.sha256.slice(0, 16) + '…')
  }
  if (!out.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('anchor-gate.mjs')) main()
