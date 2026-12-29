#!/usr/bin/env node
// 判据 DSL（S-030 必要件 1）：把「新失败模式类别」写成可编译、可注册的 spec，而不是每次手写一个 JS 函数。
// 契约：编译产物是 { id, name, invariant, template, spec, run(ctx) -> { pass, detail } }，
// run 在与类别无关的输入上返回 pass=true（不适用），因此新判据天然不会误拦其它类别的样本。
// 注册表：tools/criteria-registry.json（由 anchor-gate 闸门写入，禁止手改；坏 spec 直接报错不静默）。
// 用法：node tools/criteria-dsl.mjs [--json]   # 列出模板与已注册判据
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PATTERNS } from './failure-pattern-probes.mjs'
import { LIMITS } from './hub-limits.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
import { REGISTRY_PATH } from './data-dir.mjs'
const REGISTRY = REGISTRY_PATH

// 联合条件求值：条件对象 { path, present?, equals?, matches?, minLen?, maxLen? }；字符串等价于「字段存在」。
// 单个条件的判定是纯函数，便于跨字段（joint-forbid）与未来模板复用。
function readPath(obj, p) {
  let cur = obj
  for (const k of String(p).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[k]
  }
  return cur
}

function condText(cond) {
  if (typeof cond === 'string') return cond + ' 存在'
  const bits = [cond.path]
  if (typeof cond.present === 'boolean') bits.push(cond.present ? '存在' : '不存在')
  if ('equals' in cond) bits.push('=' + JSON.stringify(cond.equals))
  if (typeof cond.matches === 'string') bits.push('匹配 /' + cond.matches + '/')
  if (Number.isFinite(cond.minLen)) bits.push('长度≥' + cond.minLen)
  if (Number.isFinite(cond.maxLen)) bits.push('长度≤' + cond.maxLen)
  return bits.join(' ')
}

export function condMatch(obj, cond) {
  if (obj == null || typeof obj !== 'object') return false
  const spec = typeof cond === 'string' ? { path: cond } : cond
  if (!spec || typeof spec.path !== 'string') return false
  const v = readPath(obj, spec.path)
  const present = v !== undefined && v !== null
  if (!present) return typeof spec.present === 'boolean' && spec.present === false
  if (typeof spec.present === 'boolean' && !spec.present) return false
  if ('equals' in spec && v !== spec.equals) return false
  if (typeof spec.matches === 'string' && !(typeof v === 'string' && new RegExp(spec.matches).test(v))) return false
  if (Number.isFinite(spec.minLen) && !(typeof v === 'string' && v.length >= spec.minLen)) return false
  if (Number.isFinite(spec.maxLen) && !(typeof v === 'string' && v.length <= spec.maxLen)) return false
  return true
}

// 源码样本归一：接受 ctx.toolSources（{file: src}）或 ctx.sources（[{file, src}]），两者都没有即「不适用」。
function sourceEntries(ctx) {
  const fromMap = ctx?.toolSources && typeof ctx.toolSources === 'object'
    ? Object.entries(ctx.toolSources).filter(([, src]) => typeof src === 'string').map(([file, src]) => ({ file, src }))
    : []
  if (fromMap.length) return fromMap
  return Array.isArray(ctx?.sources)
    ? ctx.sources.filter((s) => s && typeof s.file === 'string' && typeof s.src === 'string').map((s) => ({ file: s.file, src: s.src }))
    : []
}

// 模板 = 判据的形态。每个模板声明它需要哪类输入，其余输入一律「不适用」。
export const TEMPLATES = {
  'shape-target': {
    needs: ['entry'],
    describe: '调度任务 target 形态：kind 必须在白名单、create.cwd 必须等于指定工作区',
    compile: (spec) => (ctx) => {
      const t = ctx?.entry?.target
      if (!t || typeof t !== 'object') return { pass: true, detail: '不适用（无 target 对象）' }
      const kinds = Array.isArray(spec.kinds) ? spec.kinds : []
      const kind = typeof t.kind === 'string' ? t.kind : ''
      const cwd = t.create && typeof t.create === 'object' ? t.create.cwd : undefined
      if (!kinds.includes(kind)) return { pass: false, detail: 'kind=' + (kind || 'none') + ' 不在允许集合 ' + kinds.join('/') }
      if (spec.cwd && cwd !== spec.cwd) return { pass: false, detail: 'cwd=' + (cwd ?? 'none') + ' 不等于 ' + spec.cwd }
      return { pass: true, detail: 'kind=' + kind + ' cwd=' + (cwd ?? 'n/a') }
    },
  },
  'text-forbid': {
    needs: ['entry'],
    describe: '任务标题/字段文本：禁止控制字符、禁止超过长度上限',
    compile: (spec) => (ctx) => {
      const rec = ctx?.entry?.record ?? ctx?.entry
      const fields = Array.isArray(spec.fields) ? spec.fields : ['title']
      const checked = []
      for (const f of fields) {
        const v = rec?.[f]
        if (typeof v !== 'string') continue
        checked.push(f)
        if (Number.isFinite(spec.minLen) && v.length < spec.minLen) {
          return { pass: false, detail: f + ' 长度 ' + v.length + ' < ' + spec.minLen }
        }
        if (Number.isFinite(spec.maxLen) && v.length > spec.maxLen) {
          return { pass: false, detail: f + ' 长度 ' + v.length + ' > ' + spec.maxLen }
        }
        if (typeof spec.forbidChars === 'string' && new RegExp(spec.forbidChars).test(v)) {
          return { pass: false, detail: f + ' 含禁用字符（' + spec.forbidChars + '）' }
        }
      }
      return { pass: true, detail: checked.length ? '文本字段合规：' + checked.join('、') : '不适用（无可检查文本字段）' }
    },
  },
  'margin-ratio': {
    needs: ['measure'],
    describe: '任何带读数的上限：余量比例不得低于阈值',
    compile: (spec) => (ctx) => {
      const v = ctx?.measure?.[spec.metric]
      if (!Number.isFinite(v)) return { pass: true, detail: '不适用（无 ' + spec.metric + ' 读数）' }
      // 上限优先级：样本注入的 limits > spec 显式值 > 全局单源 LIMITS（模板不能只认注入值，否则在真实样本上永远「缺上限」）。
      const limit = Number.isFinite(ctx?.limits?.[spec.metric]) ? ctx.limits[spec.metric] : (Number.isFinite(spec.limit) ? spec.limit : LIMITS[spec.metric])
      if (!Number.isFinite(limit)) return { pass: false, detail: spec.metric + ' 缺上限，无法判断余量' }
      const margin = (limit - v) / limit
      if (margin < spec.ratio) return { pass: false, detail: spec.metric + ' 余量 ' + (margin * 100).toFixed(1) + '% < ' + (spec.ratio * 100) + '%（' + v + '/' + limit + '）' }
      return { pass: true, detail: spec.metric + ' 余量 ' + (margin * 100).toFixed(1) + '%' }
    },
  },
  'pattern-forbid': {
    needs: ['toolSources'],
    describe: '源码/文本内容禁止匹配某模式（用于口径、硬编码等静态约束）',
    compile: (spec) => (ctx) => {
      const sources = ctx?.toolSources
      if (!sources || typeof sources !== 'object') return { pass: true, detail: '不适用（无源码样本）' }
      const re = new RegExp(spec.regex, spec.flags ?? '')
      for (const [file, src] of Object.entries(sources)) {
        if (typeof src !== 'string') continue
        if (re.test(src)) return { pass: false, detail: file + ' 命中禁用模式 ' + spec.regex }
      }
      return { pass: true, detail: '未命中禁用模式（' + Object.keys(sources).length + ' 个文件）' }
    },
  },
  'time-window': {
    needs: ['entry'],
    describe: '任务时间字段：不得晚于「现在 + 容差」、不得早于给定下限（时钟异常/导入错误的常见形态）',
    compile: (spec) => (ctx) => {
      const path = spec.field ?? 'record.createdAt'
      const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
      const v = get(ctx?.entry, path)
      if (typeof v !== 'string') return { pass: true, detail: '不适用（无时间字段 ' + path + '）' }
      const t = Date.parse(v)
      if (!Number.isFinite(t)) return { pass: false, detail: path + ' 不可解析：' + v.slice(0, 40) }
      const now = Number.isFinite(spec.now) ? spec.now : Date.now()
      if (spec.notFuture && t > now + (spec.skewMs ?? 86400000)) {
        return { pass: false, detail: path + '=' + v + ' 晚于当前时间（容差 ' + Math.round((spec.skewMs ?? 86400000) / 3600000) + 'h）' }
      }
      if (typeof spec.notBefore === 'string' && t < Date.parse(spec.notBefore)) {
        return { pass: false, detail: path + '=' + v + ' 早于下限 ' + spec.notBefore }
      }
      return { pass: true, detail: path + ' 合规（' + v + '）' }
    },
  },
  'combo-forbid': {
    needs: ['entry'],
    describe: '字段组合约束：当样本匹配 when 时，禁止某字段出现（或要求某字段存在）',
    compile: (spec) => (ctx) => {
      const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
      const when = spec.when ?? null
      if (when && get(ctx?.entry, when.path) !== when.equals) return { pass: true, detail: '不适用（when 不匹配）' }
      for (const f of spec.forbid ?? []) {
        if (get(ctx?.entry, f) !== undefined) {
          return { pass: false, detail: f + ' 不应出现（' + (when ? when.path + '=' + when.equals : '') + '）' }
        }
      }
      for (const f of spec.require ?? []) {
        if (get(ctx?.entry, f) === undefined) return { pass: false, detail: f + ' 缺失' }
      }
      return { pass: true, detail: '字段组合合规' }
    },
  },
  'joint-forbid': {
    needs: ['entry', 'toolSources'],
    describe: '联合约束：多个字段条件同时成立时才拦（跨字段）；门限只允许一处正文，其它文件重复写同一门限的裸值即拦（跨文件）',
    compile: (spec) => {
      // 编译期校验 spec：坏判据必须在注册前报错，不能等到运行期才崩或静默放行。
      const id = spec?.id ?? 'joint-forbid'
      const hasField = ['all', 'forbid', 'require'].some((k) => Array.isArray(spec?.[k]))
      const conds = [...(spec?.all ?? []), ...(spec?.forbid ?? []), ...(spec?.require ?? [])]
      if (hasField) {
        if (!conds.length) throw new Error('判据 ' + id + ' 的联合条件为空（all/forbid/require 至少要有一条）')
        for (const c of conds) {
          if (typeof c === 'string') { if (!c.trim()) throw new Error('判据 ' + id + ' 的条件为空串'); continue }
          if (!c || typeof c.path !== 'string' || !c.path.trim()) throw new Error('判据 ' + id + ' 的条件缺 path')
          const hasPred = typeof c.present === 'boolean' || ('equals' in c) || typeof c.matches === 'string'
            || Number.isFinite(c.minLen) || Number.isFinite(c.maxLen)
          if (!hasPred) throw new Error('判据 ' + id + ' 的条件 ' + c.path + ' 没有任何约束（present/equals/matches/minLen/maxLen）')
          if (typeof c.matches === 'string') { try { new RegExp(c.matches) } catch { throw new Error('判据 ' + id + ' 的正则非法：' + c.matches) } }
        }
      }
      const files = spec?.files ?? null
      if (files) {
        if (typeof files.canonical !== 'string' || !files.canonical.trim()) throw new Error('判据 ' + id + ' 的 files.canonical 必须是文件名')
        if (!Array.isArray(files.replicas) || files.replicas.length === 0) throw new Error('判据 ' + id + ' 的 files.replicas 必须是非空文件名模式数组')
        for (const p of files.replicas) { try { new RegExp(p) } catch { throw new Error('判据 ' + id + ' 的 replicas 模式非法：' + p) } }
        if (!Array.isArray(files.keys) || files.keys.length === 0) throw new Error('判据 ' + id + ' 的 files.keys 必须是非空键名数组')
        for (const k of files.keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error('判据 ' + id + ' 的门限键名非法：' + k)
      }
      if (!hasField && !files) throw new Error('判据 ' + id + ' 必须给出 all/forbid/require（跨字段）或 files（跨文件）之一')

      return (ctx) => {
        const notes = []
        let applicable = false
        // 跨字段联合：先判前置（all），成立后才检查禁止/要求；不成立即「不适用」而非放行缺陷。
        if (hasField) {
          const entry = ctx?.entry
          if (entry && typeof entry === 'object') {
            applicable = true
            const all = spec.all ?? []
            const pre = all.map(condText).join(' ∧ ') || '（无前置）'
            if (all.every((c) => condMatch(entry, c))) {
              for (const c of spec.forbid ?? []) {
                if (condMatch(entry, c)) return { pass: false, detail: '联合禁止命中：' + condText(c) + '（前置 ' + pre + '）' }
              }
              for (const c of spec.require ?? []) {
                if (!condMatch(entry, c)) {
                  const field = typeof c === 'string' ? c : (c?.path ?? '?')
                  return { pass: false, detail: '联合要求缺失：缺少 ' + field + '（前置 ' + pre + '）' }
                }
              }
              notes.push('字段联合合规（前置 ' + pre + '）')
            } else {
              notes.push('字段联合前置不成立（不适用）')
            }
          }
        }
        // 跨文件联合：canonical 定义权威值，replicas 里同名门限再写同一权威数字即「正文重复」（口径漂移的根源）。
        // 只认「键名后紧跟权威值」：`key: 16384`、`key = 16384`、`indexBytes, 16384`（函数实参位）都算；
        // 读数形（`indexBytes: 9000`）值不同则不命中；`LIMITS.indexBytes` 不命中。
        if (files) {
          const srcs = sourceEntries(ctx)
          const canon = srcs.find((s) => s.file === files.canonical)
          if (!canon) {
            notes.push('跨文件检查不适用（样本里没有 ' + files.canonical + '）')
          } else {
            const keyValue = (k, src) => {
              const m = new RegExp('\\b' + k + '\\s*[:=,]\\s*(\\d+)').exec(src)
              return m ? +m[1] : null
            }
            const authoritative = {}
            for (const k of files.keys) {
              const v = keyValue(k, canon.src)
              if (v !== null) authoritative[k] = v
            }
            if (Object.keys(authoritative).length === 0) {
              notes.push('跨文件检查不适用（' + files.canonical + ' 未定义这些门限）')
            } else {
              applicable = true
              const replicaFiles = srcs.filter((s) => s.file !== canon.file
                && files.replicas.some((p) => new RegExp(p).test(s.file)))
              for (const f of replicaFiles) {
                for (const [k, v] of Object.entries(authoritative)) {
                  // replicas 是 spec 显式声明的少数脚本（不含注入读数），因此「键名后紧跟整数」即可判为正文重复／口径不一致。
                  // 前置 `(?<!.)` 排除成员访问写法（LIMITS.indexBytes 是单源取数，不是重复正文）。
                  const re = new RegExp('(?<!\\.)\\b' + k + '\\b\\s*[:=,]?\\s*(\\d+)')
                  const m = re.exec(f.src)
                  if (m) {
                    const line = f.src.slice(0, m.index).split(/\r?\n/).length
                    const why = +m[1] === v ? '重复写门限' : '口径不一致（写 ' + m[1] + '，权威 ' + v + '）'
                    return { pass: false, detail: f.file + ':' + line + ' ' + why + ' ' + k + '（权威值在 ' + canon.file + '，应改用单源取数 LIMITS.' + k + '）' }
                  }
                }
              }
              notes.push('门限 ' + Object.keys(authoritative).join('/') + ' 仅在 ' + canon.file + ' 有正文')
            }
          }
        }
        return { pass: true, detail: notes.join('；') || '不适用（无 entry 也无源码样本）' }
      }
    },
  },
}

export function compileSpec(spec) {
  const tpl = TEMPLATES[spec?.template]
  if (!tpl) throw new Error('未注册的判据模板：' + (spec?.template ?? 'none'))
  if (typeof spec.id !== 'string' || !spec.id.trim()) throw new Error('判据 spec 缺 id')
  if (typeof spec.invariant !== 'string' || spec.invariant.trim().length < 10) throw new Error('判据 ' + spec.id + ' 的 invariant 过短（≥10 字）')
  return {
    id: spec.id,
    name: spec.name ?? spec.id,
    invariant: spec.invariant,
    template: spec.template,
    source: 'registry',
    spec,
    run: tpl.compile(spec),
  }
}

/** 读注册表；文件不存在视为「尚未注册任何判据」。坏条目直接抛错，不静默跳过。 */
export function loadRegistry(file = REGISTRY) {
  if (!existsSync(file)) return { version: 0, updatedAt: null, entries: [] }
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(raw.entries)) throw new Error('注册表结构非法：缺 entries 数组')
  return raw
}

/** 全部判据 = 基础七类 + 注册表新增。基础判据 source='builtin'，形态与注册判据一致。 */
export function allCriteria(file = REGISTRY) {
  const builtin = PATTERNS.map((p) => ({ ...p, source: 'builtin' }))
  const reg = loadRegistry(file)
  const extra = reg.entries.filter((e) => e.status !== 'retired').map((e) => {
    const c = compileSpec(e.spec)
    return { ...c, registeredAt: e.registeredAt ?? null, evidence: e.evidence ?? null }
  })
  const ids = [...builtin, ...extra].map((c) => c.id)
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (dup.length) throw new Error('判据 id 重复：' + dup.join('、'))
  return { criteria: [...builtin, ...extra], version: reg.version ?? 0 }
}

function main() {
  const asJson = process.argv.includes('--json')
  const { criteria, version } = allCriteria()
  if (asJson) {
    console.log(JSON.stringify({ version, criteria: criteria.map((c) => ({ id: c.id, template: c.template ?? 'builtin', source: c.source, invariant: c.invariant })) }, null, 2))
    return
  }
  console.log('判据 DSL：模板 ' + Object.keys(TEMPLATES).length + ' 种，注册表版本 ' + version + '，判据 ' + criteria.length + ' 条')
  for (const [k, t] of Object.entries(TEMPLATES)) console.log('  模板 ' + k + ' — ' + t.describe + '（需要 ' + t.needs.join('/') + '）')
  for (const c of criteria) console.log('  ' + c.id + '（' + (c.template ?? '内置') + '，' + c.source + '）')
}

if (process.argv[1]?.endsWith('criteria-dsl.mjs')) main()
