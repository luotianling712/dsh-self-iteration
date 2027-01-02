#!/usr/bin/env node
// 注册表元规则（S-027）：六张注册表之间的一致性校验。目的是让「机制扩了、覆盖没跟上」自动变红。
// 校验对象：
//   1. LIMITS ↔ LIMIT_KIND（值必须有分类；分类值合法；不得有孤儿键）
//   2. absolute 上限 ↔ LIMIT_STEMS（新增绝对上限必须配语义词根，否则漂移探测有盲区）
//   3. MECHANISM_TOUCHES ↔ TOUCH_PROBES（新增机制面必须配探测器类别；映射不得指向未注册探测器）
//   4. PATTERNS ↔ CATEGORIES（七类必须都有探测器；探测器 id 不得混入 structural）
//   5. self-check 的 check 名 + 判定函数返回的 name ↔ CHECK_CLASS（新增检查必须归类；不得留僵尸登记）
//   6. 发布门正例模板里的 probe 必须都已注册
// 所有输入都可经 opts 注入（r6 用它验证元规则自己也会红，避免「排序后自证」那类纸面绿）。
// 用法：node tools/registry-meta.mjs [--json]
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CHECK_CLASS, CATEGORIES } from './check-registry.mjs'
import { LIMITS, LIMIT_KIND } from './domains/hub/hub-limits.mjs'
import { LIMIT_STEMS, PATTERNS } from './failure-pattern-probes.mjs'
import { CORE_LIB, WORKSPACE } from './domains/hub/hub-metrics.mjs'
import { REGISTRY_PATH } from './data-dir.mjs'
import { MECHANISM_TOUCHES, NON_MECHANISM_TOUCHES, TOUCH_PROBES } from './invariant-coverage.mjs'
import { compileSpec } from './criteria-dsl.mjs'

const SELF_CHECK = join(CORE_LIB, 'proactive-self-check.mjs')
// 判定函数里返回的检查项（name: '...'）也是自检项，必须纳入分类校验；否则动态判定项会绕过元规则。
const JUDGE_MODULE = join(CORE_LIB, 'weekly-invariant.mjs')
const TEMPLATE = join(WORKSPACE, 'logs', 'baseline', 'invariants-template.json')
const CRITERIA_REGISTRY = REGISTRY_PATH
const KIND_VALUES = new Set(['absolute', 'soft', 'delta', 'ratio', 'baseline'])

function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

// 口径漂移检测扫的是 tools/*.mjs 的实现目录：独立仓库读包内 lib，工作区读 tools 薄包装层。
function toolSourcesDir() {
  const wsTools = join(WORKSPACE, 'tools')
  if (existsSync(wsTools) && readdirSync(wsTools).some((f) => f.endsWith('.mjs') && readText(join(wsTools, f)).includes('薄包装'))) {
    return wsTools
  }
  return CORE_LIB
}
const TOOLS_SOURCE_DIR = toolSourcesDir()

export function checkRegistryMeta(opts = {}) {
  const limits = opts.limits ?? LIMITS
  const limitKind = opts.limitKind ?? LIMIT_KIND
  const stems = opts.stems ?? LIMIT_STEMS
  const patterns = opts.patterns ?? PATTERNS
  const touchProbes = opts.touchProbes ?? TOUCH_PROBES
  const mechTouches = opts.mechTouches ?? MECHANISM_TOUCHES
  const nonMech = opts.nonMech ?? NON_MECHANISM_TOUCHES
  const checkClass = opts.checkClass ?? CHECK_CLASS
  const categories = opts.categories ?? CATEGORIES
  const selfCheckSrc = opts.selfCheckSrc ?? readText(SELF_CHECK)
  const judgeSrc = opts.judgeSrc ?? readText(JUDGE_MODULE)
  const toolsDir = opts.toolsDir ?? TOOLS_SOURCE_DIR
  const template = 'template' in opts ? opts.template : (existsSync(TEMPLATE) ? JSON.parse(readFileSync(TEMPLATE, 'utf8')) : null)

  const errors = []
  const warnings = []
  const probeIds = patterns.map((p) => p.id)

  // 1. LIMITS ↔ LIMIT_KIND
  for (const k of Object.keys(limits)) {
		if (!(k in limitKind)) errors.push('LIMITS.' + k + ' 缺分类（LIMIT_KIND）——新上限必须先声明 absolute/soft/delta/ratio/baseline')
  }
  for (const [k, kind] of Object.entries(limitKind)) {
    if (!(k in limits)) errors.push('LIMIT_KIND.' + k + ' 指向不存在的门限（孤儿键）')
    if (!KIND_VALUES.has(kind)) errors.push('LIMIT_KIND.' + k + ' 的分类值非法：' + kind)
  }

  // 2. absolute ↔ 语义词根
  const absoluteKeys = Object.keys(limits).filter((k) => limitKind[k] === 'absolute')
  for (const k of absoluteKeys) {
    if (!stems[k]) errors.push('绝对上限 ' + k + ' 未配语义词根（口径漂移探测会漏）')
  }
  for (const k of Object.keys(stems)) {
    if (!(k in limits)) errors.push('LIMIT_STEMS.' + k + ' 指向不存在的门限（孤儿词根）')
  }

  // 3. 机制面 ↔ 探测器映射
  for (const t of mechTouches) {
    if (!touchProbes[t]) errors.push('机制面 ' + t + ' 未配探测器映射（TOUCH_PROBES）——新增机制面必须声明由哪类探测器覆盖')
  }
  for (const t of Object.keys(touchProbes)) {
    if (!mechTouches.includes(t)) errors.push('TOUCH_PROBES.' + t + ' 不是已登记的机制面（孤儿映射）')
    for (const id of touchProbes[t]) {
      if (!probeIds.includes(id)) errors.push('TOUCH_PROBES.' + t + ' 指向未注册探测器：' + id)
    }
  }
  for (const t of nonMech) {
    if (touchProbes[t]) errors.push('非机制面 ' + t + ' 不应要求探测器覆盖（映射与分类矛盾）')
  }

  // 4. 七类 ↔ 探测器
  for (const c of categories) {
    if (c === 'structural') continue
    if (!probeIds.includes(c)) errors.push('类别 ' + c + ' 没有对应探测器')
  }
  if (new Set(probeIds).size !== probeIds.length) errors.push('探测器 id 重复：' + probeIds.join('、'))

  // 5. 自检检查项 ↔ 分类表
  if (!selfCheckSrc) errors.push('自检脚本不可读，无法校验检查项分类：' + SELF_CHECK)
  else if (!judgeSrc) errors.push('判定函数不可读，无法校验动态检查项分类：' + JUDGE_MODULE)
  else {
    const found = new Set()
    for (const m of selfCheckSrc.matchAll(/check\('([A-Za-z0-9_]+)'/g)) found.add(m[1])
    for (const m of selfCheckSrc.matchAll(/checkIf\('[A-Za-z0-9_]+',\s*'([A-Za-z0-9_]+)'/g)) found.add(m[1])
    for (const m of judgeSrc.matchAll(/name: '([A-Za-z0-9_]+)'/g)) found.add(m[1])
    for (const dir of [CORE_LIB, toolsDir]) {
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
        const src = readText(join(dir, f))
        for (const m of src.matchAll(/check\('([A-Za-z0-9_]+)'/g)) found.add(m[1])
        for (const m of src.matchAll(/checkIf\('[A-Za-z0-9_]+',\s*'([A-Za-z0-9_]+)'/g)) found.add(m[1])
      }
    }
    for (const name of found) {
      if (!checkClass[name]) errors.push('自检项 ' + name + ' 未登记分类（CHECK_CLASS）——新增检查必须先说清它覆盖哪类失败')
    }
    for (const name of Object.keys(checkClass)) {
      if (!found.has(name)) errors.push('CHECK_CLASS.' + name + ' 在自检脚本/判定函数里已不存在（僵尸登记）')
    }
    for (const [name, cats] of Object.entries(checkClass)) {
      if (!Array.isArray(cats) || cats.length === 0) { errors.push('CHECK_CLASS.' + name + ' 必须至少归属一类'); continue }
      for (const c of cats) {
        if (!categories.includes(c)) errors.push('CHECK_CLASS.' + name + ' 的类别非法：' + c)
      }
    }
    for (const c of categories) {
      if (c === 'structural') continue
      const covered = Object.values(checkClass).some((cats) => cats.includes(c))
      if (!covered) warnings.push('类别 ' + c + ' 没有任何自检项直接承接（由探测器覆盖，可接受但值得确认）')
    }
  }

  // 6. 发布门正例模板
  if (template) {
    for (const it of template.invariants ?? []) {
      const p = it?.probe
      if (typeof p === 'string' && !p.startsWith('manual:') && !probeIds.includes(p)) {
        errors.push('正例模板里的探测器未注册：' + p)
      }
    }
  } else {
    warnings.push('未找到发布门正例模板：' + TEMPLATE)
  }

  // 7. 判据注册表（自动注册的判据）：spec 必须可编译、id 不得与既有判据重复（重复即等同覆盖/放宽）
  const registryFile = opts.registryFile ?? CRITERIA_REGISTRY
  try {
    const reg = existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, 'utf8')) : { version: 0, entries: [] }
    if (!Array.isArray(reg.entries)) errors.push('判据注册表结构非法：entries 不是数组')
    else {
      const ids = new Set(probeIds)
      for (const e of reg.entries) {
        try {
          const c = (opts.compileSpec ?? compileSpec)(e.spec)
          if (ids.has(c.id)) errors.push('注册判据 id 与既有判据重复：' + c.id + '（只允许追加新类别，不允许覆盖）')
          ids.add(c.id)
        } catch (err) {
          errors.push('注册判据不可编译：' + String(err?.message ?? err).slice(0, 90))
        }
      }
    }
  } catch (err) {
    errors.push('判据注册表不是合法 JSON：' + registryFile + ' — ' + String(err?.message ?? err).slice(0, 60))
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    details: {
      limits: Object.keys(limits).length,
      absoluteKeys,
      mechanismTouches: mechTouches.length,
      probes: probeIds,
      checkClasses: Object.keys(checkClass).length,
      checkedAt: new Date().toISOString(),
    },
  }
}

function main() {
  const asJson = process.argv.includes('--json')
  const r = checkRegistryMeta()
  if (asJson) console.log(JSON.stringify(r, null, 2))
  else {
    console.log('注册表元规则：' + (r.ok ? '全部一致 ✓' : r.errors.length + ' 项不一致 ✗'))
    for (const e of r.errors) console.log('  ✗ ' + e)
    for (const w of r.warnings) console.log('  ! ' + w)
    if (r.ok) console.log('（' + r.details.limits + ' 个门限、' + r.details.mechanismTouches + ' 个机制面、' + r.details.probes.length + ' 个探测器、' + r.details.checkClasses + ' 个检查项分类）')
  }
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('registry-meta.mjs')) main()
