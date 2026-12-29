#!/usr/bin/env node
// 不变量覆盖门（S-022 第四机制）：改动必须同时说清「触及哪些机制面 / 对应哪条不变量 / 用哪个覆盖用例验证」，
// 缺一即不通过。目的是堵住「发现问题就加一条检查然后发布」的补丁式退化：缺少不变量声明的改动过不了门。
// 用法：
//   node tools/invariant-coverage.mjs --changes logs/baseline/v2.19.0-changes.json [--json]
// 改动声明格式（JSON）：
//   {
//     "touch": ["schedule", "session"],          // 触及的机制面，须在 TOUCH 注册表内
//     "mechanism": true,                         // 是否触及机制；纯文档/文案改动须显式写 false
//     "invariants": [
//       { "statement": "定时任务每次投递新建会话，上下文不累积",
//         "probe": "reuse-accumulation",         // 必须是已注册探测器，或 manual:<≥8字说明>
//         "case": "logs/self-iteration-test-20261227/invariant-matrix-result.json" }
//     ],
//     "coverage": ["tools/invariant-matrix.mjs"]  // 覆盖脚本/快照，必须真实存在且（脚本）语法可解析
//   }
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PATTERNS, runProbes } from './failure-pattern-probes.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()

// 机制面：改动这些就改变运行语义，必须有对应不变量与覆盖用例。
export const MECHANISM_TOUCHES = ['schedule', 'session', 'threshold', 'cleanup', 'persistence', 'compare', 'append', 'gate']
// 非机制面：允许 mechanism=false，但仍须显式声明，不能靠不写来隐式放行。
export const NON_MECHANISM_TOUCHES = ['docs', 'copy', 'ui-text', 'version', 'changelog', 'test-only']

// 机制面 → 至少需要覆盖的探测器类别。映射按「这类改动最容易在哪一类失败模式上翻车」定，不是按历史实例。
export const TOUCH_PROBES = {
  schedule: ['assumption-invalid', 'reuse-accumulation'],
  session: ['assumption-invalid', 'reuse-accumulation'],
  threshold: ['zero-margin', 'drift-single-source'],
  cleanup: ['reuse-accumulation', 'temporal-inversion'],
  persistence: ['unbounded-append', 'drift-single-source'],
  compare: ['temporal-inversion'],
  append: ['unbounded-append'],
  gate: ['implicit-exemption'],
}

const REGISTERED_PROBES = PATTERNS.map((p) => p.id)

export function checkCoverage(decl, opts = {}) {
  const errors = []
  const warnings = []
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) {
    return { ok: false, errors: ['改动声明缺失或不是 JSON 对象'], warnings, details: {} }
  }

  // 1. 触及面必须登记过，生造词不能用来逃逸
  const touch = decl.touch
  if (!Array.isArray(touch) || touch.length === 0 || touch.some((t) => typeof t !== 'string' || !t.trim())) {
    errors.push('touch 必须是至少一项的字符串数组（说清改动触及的机制面）')
  }
  const knownTouches = [...MECHANISM_TOUCHES, ...NON_MECHANISM_TOUCHES]
  const unknownTouches = (Array.isArray(touch) ? touch : []).filter((t) => !knownTouches.includes(t))
  if (unknownTouches.length) errors.push('未知改动面：' + unknownTouches.join('、') + '（须先在 TOUCH 注册表登记）')

  // 2. mechanism 必须显式，且不能「声明不算机制却改机制面」
  if (typeof decl.mechanism !== 'boolean') errors.push('mechanism 必须是布尔值（纯文档改动也要显式写 false）')
  const mechTouches = (Array.isArray(touch) ? touch : []).filter((t) => MECHANISM_TOUCHES.includes(t))
  if (decl.mechanism === true && mechTouches.length === 0) errors.push('mechanism=true 但 touch 未声明任何机制面')
  if (decl.mechanism === false && mechTouches.length > 0) {
    errors.push('touch 含机制面（' + mechTouches.join('、') + '）却声明 mechanism=false，属隐性豁免')
  }

  // 3. 不变量逐条校验
  const invariants = Array.isArray(decl.invariants) ? decl.invariants : []
  if (decl.mechanism === true && invariants.length === 0) errors.push('机制类改动必须声明至少一条不变量（陈述系统必须永远满足什么）')
  if (decl.invariants !== undefined && !Array.isArray(decl.invariants)) errors.push('invariants 必须是数组')
  const declaredProbes = []
  invariants.forEach((it, i) => {
    const label = 'invariants[' + i + ']'
    if (typeof it?.statement !== 'string' || it.statement.trim().length < 10) {
      errors.push(label + '：不变量陈述缺失或过短（≥10 字，须是机制级陈述而非检查项名）')
    }
    const probe = typeof it?.probe === 'string' ? it.probe.trim() : ''
    if (!probe) errors.push(label + '：缺覆盖探测器（probe）')
    else if (probe.startsWith('manual:')) {
      if (probe.slice('manual:'.length).trim().length < 8) errors.push(label + '：manual 说明过短（≥8 字）')
    } else if (!REGISTERED_PROBES.includes(probe)) errors.push(label + '：探测器未注册（' + probe + '）')
    else declaredProbes.push(probe)
    const cs = typeof it?.case === 'string' ? it.case.trim() : ''
    if (!cs) errors.push(label + '：缺覆盖用例（case：矩阵/回归脚本或快照路径）')
    else if (cs.startsWith('probe:')) {
      const id = cs.slice('probe:'.length)
      if (!REGISTERED_PROBES.includes(id)) errors.push(label + '：case 指向未注册探测器（' + id + '）')
    } else if (!existsSync(resolve(WORKSPACE, cs))) {
      errors.push(label + '：覆盖用例不存在（' + cs + '）')
    }
  })

  // 4. 触及面 → 探测器类别的覆盖要求
  for (const t of mechTouches) {
    const need = TOUCH_PROBES[t] ?? []
    const miss = need.filter((id) => !declaredProbes.includes(id))
    if (miss.length) errors.push('改动面 ' + t + ' 缺少 ' + miss.join('、') + ' 类覆盖（须在 invariants 里声明对应 probe）')
  }

  // 5. 覆盖用例必须真实可运行/可解析
  const coverage = Array.isArray(decl.coverage) ? decl.coverage : []
  if (coverage.length === 0) errors.push('coverage 不能为空（至少一项覆盖脚本或快照）')
  for (const c of coverage) {
    if (typeof c !== 'string' || !c.trim()) { errors.push('coverage 项必须是非空路径'); continue }
    const p = resolve(WORKSPACE, c)
    if (!existsSync(p)) { errors.push('coverage 文件不存在：' + c); continue }
    if (p.endsWith('.mjs') || p.endsWith('.js')) {
      try { execFileSync(process.execPath, ['--check', p], { stdio: ['ignore', 'pipe', 'pipe'] }) }
      catch (err) { errors.push('coverage 脚本语法不通过：' + c + ' — ' + String(err?.message ?? err).split('\n')[0].slice(0, 80)) }
    } else if (p.endsWith('.json')) {
      try { JSON.parse(readFileSync(p, 'utf8')) } catch { errors.push('coverage 快照不是合法 JSON：' + c) }
    }
  }

  // 6. 声明的探测器必须此刻真实通过（不接受「登记了就算覆盖」）
  const probeResults = opts.skipProbes ? [] : runProbes()
  for (const id of declaredProbes) {
    const r = probeResults.find((x) => x.id === id)
    if (!r) { errors.push('探测器 ' + id + ' 未运行（覆盖无法验证）'); continue }
    if (!r.pass) errors.push('探测器 ' + id + ' 当前不通过：' + r.detail)
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    details: {
      mechanism: decl.mechanism ?? null,
      touches: touch ?? null,
      mechTouches,
      declaredProbes,
      requiredProbes: [...new Set(mechTouches.flatMap((t) => TOUCH_PROBES[t] ?? []))],
      coverage,
      probes: probeResults.map((r) => ({ id: r.id, pass: r.pass })),
    },
  }
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const i = args.indexOf('--changes')
  const path = i >= 0 ? args[i + 1] : args.find((a) => !a.startsWith('--'))
  if (!path) { console.error('用法：node tools/invariant-coverage.mjs --changes <改动声明.json> [--json]'); process.exit(1) }
  let decl
  try { decl = JSON.parse(readFileSync(resolve(WORKSPACE, path), 'utf8')) }
  catch (err) { console.error('改动声明不是合法 JSON：' + String(err?.message ?? err).slice(0, 120)); process.exit(1) }
  const r = checkCoverage(decl)
  if (asJson) console.log(JSON.stringify(r, null, 2))
  else {
    console.log('不变量覆盖门：' + (r.ok ? '通过 ✓' : '不通过 ✗'))
    if (r.details.mechTouches?.length) console.log('机制面：' + r.details.mechTouches.join('、') + '；已声明探测器：' + (r.details.declaredProbes.join('、') || '无'))
    for (const e of r.errors) console.log('  ✗ ' + e)
  }
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('invariant-coverage.mjs')) main()
