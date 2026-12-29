#!/usr/bin/env node
// 判据提案流水线（S-030 必要件 3）：失败样本 → 模板搜索 → 候选判据 → 锚集门 → 自动注册 + 版本快照。
// 模型/人只提供样本与期望，不再手写探测器；判据是否可用由锚集门判定（不由候选自己判定）。
// 注册是自动的：锚集门通过即写入注册表（因为批准权实质在不可变锚集，不在人）。
// 用法：
//   node tools/propose-criteria.mjs --demo        # 用内置「标题含控制字符」样本跑完整链路
//   node tools/propose-criteria.mjs --sample <样本.json> [--json]
import { existsSync, readFileSync } from 'node:fs'
import { registerCandidate, verifyCandidate } from './anchor-gate.mjs'
import { allCriteria, compileSpec } from './criteria-dsl.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
const HANDOFF_SRC = "if (origin === 'subagent') skip()\n"

// 内置演示样本：标题含控制字符。七类基础判据全放行（它们不看标题），因此它是「现有类别覆盖不到」的样本。
export const NEW_SAMPLE = {
  name: '任务标题含控制字符',
  ctx: {
    offline: true,
    entry: {
      record: { title: '每周自巡检记忆中枢\u0007', createdAt: '2026-12-26T15:39:53.319Z' },
      target: { kind: 'new', create: { cwd: WORKSPACE, agentPreset: 'cordis' } },
    },
    entryCount: 1,
    favorites: [],
    handoffSrc: HANDOFF_SRC,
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
}

// 模板参数搜索空间（按成本从低到高；不做通用程序合成，只做模板实例枚举）。
export const SEARCH_SPACE = [
  {
    id: 'title-control-chars', template: 'text-forbid', name: '任务标题字符集与长度约束',
    invariant: '任务标题不得含控制字符，且长度不超过 40 字（下游用它做会话标题与文件命名）',
    fields: ['title'], forbidChars: '[\\u0000-\\u001f\\u007f]', maxLen: 40,
  },
  {
    id: 'title-too-short', template: 'text-forbid', name: '任务标题长度下限',
    invariant: '任务标题不得短于 3 个字，避免下游标题为空或占位',
    fields: ['title'], maxLen: 0,
  },
  {
    id: 'task-created-not-future', template: 'time-window', name: '任务创建时间不得在未来',
    invariant: '调度任务的 createdAt 不得晚于当前时间（容差 1 天），防止时钟异常或导入错误产生永不正确触发的任务',
    field: 'record.createdAt', notFuture: true, skewMs: 86400000,
  },
  {
    id: 'new-target-no-sessionid', template: 'combo-forbid', name: 'new 形态不得携带 sessionId',
    invariant: 'target.kind=new 时不得出现 sessionId；两者并存说明配置漂移或人工改错，任务会投递到错误会话',
    when: { path: 'target.kind', equals: 'new' }, forbid: ['target.sessionId'],
  },
  {
    id: 'task-prompt-not-empty', template: 'text-forbid', name: '任务 prompt 不得为空',
    invariant: '调度任务的 prompt 不得为空串（空 prompt 会投递一个没有指令的会话，等于空跑并浪费一次调度）',
    fields: ['prompt'], minLen: 1,
  },
  {
    id: 'target-kind-whitelist', template: 'shape-target', name: 'target 形态白名单',
    invariant: '调度任务只允许 new 形态并落在指定工作区，避免形态漂移',
    kinds: ['new'], cwd: WORKSPACE,
  },
  // 联合约束（模板 7）：跨字段只要命中一条前置就同时要求多个字段（旧 combo 一次只能要求一个）；
  // 跨文件把「门限只允许一处正文」变成可判定项，补静态模式逐文件独立测试的盲区。
  {
    id: 'rrule-task-fields', template: 'joint-forbid', name: 'rrule 任务字段完整性（联合约束）',
    invariant: 'record.kind=rrule 的调度任务必须同时带 rrule、scheduledAt 与 prompt 字段；缺任一说明任务记录不完整，调度时不会触发或空跑',
    all: [{ path: 'record.kind', equals: 'rrule' }],
    require: ['record.rrule', 'record.scheduledAt', { path: 'record.prompt', minLen: 1 }],
  },
  {
    id: 'limit-single-source', template: 'joint-forbid', name: '门限唯一正文（跨文件）',
    invariant: '门限值只允许在 hub-limits.mjs 定义一次；其它脚本在门限名后直接写数字（含函数实参位）即为正文重复或口径不一致，改一处必漂移另一处',
    files: {
      canonical: 'hub-limits.mjs',
      replicas: ['memory-lint\\.mjs', 'growth-budget-check\\.mjs', 'hub-baseline-check\\.mjs'],
      keys: ['indexBytes', 'indexCharsHint', 'promptChars', 'highSimilar', 'injectedCount'],
    },
  },
]

/** 用样本与期望搜索候选：返回第一个通过锚集门的 spec；都不通过则返回候选与各自的拒绝理由。 */
export function propose(sample = NEW_SAMPLE, opts = {}) {
  const all = allCriteria()
  const base = all.criteria.filter((c) => c.source === 'builtin')
  const basePass = base.every((c) => c.run(sample.ctx).pass)
  if (!basePass) {
    return { ok: false, reason: '样本已被基础判据拦截，不构成新类别候选（应先归入既有类别）', attempts: [] }
  }
  // 已在注册表里的判据如果已经拦下这个样本，就不需要再搜：避免为「重复覆盖」反复注册同义判据。
  const coveredBy = all.criteria
    .filter((c) => c.source === 'registry')
    .find((c) => !c.run(sample.ctx).pass)
  if (coveredBy) {
    return { ok: false, reason: '样本已被已注册判据覆盖，无需新判据：' + coveredBy.id, coveredBy: coveredBy.id, attempts: [] }
  }
  const registeredIds = new Set(all.criteria.map((c) => c.id))
  const attempts = []
  for (const spec of SEARCH_SPACE) {
    // 同 id 已在注册表：说明该类已覆盖，跳过而不是让闸门把它当成「覆盖既有判据」。
    if (registeredIds.has(spec.id)) { attempts.push({ id: spec.id, ok: false, problems: ['已注册，跳过'] }); continue }
    const v = opts.register === false ? verifyCandidate(spec, [sample]) : registerCandidate(spec, [sample], opts.evidence ?? 'propose-criteria 自动注册')
    attempts.push({ id: spec.id, ok: v.ok, problems: v.problems ?? [] })
    if (v.ok) {
      // dry-run：不注册，直接用编译结果验证样本判定。
      if (opts.register === false) {
        return { ok: true, spec, registryVersion: null, verdictOnSample: compileSpec(spec).run(sample.ctx), attempts }
      }
      const after = allCriteria()
      const criterion = after.criteria.find((c) => c.id === spec.id)
      return {
        ok: true,
        spec,
        registryVersion: after.version,
        verdictOnSample: criterion.run(sample.ctx),
        attempts,
      }
    }
  }
  return { ok: false, reason: '搜索空间内没有模板实例能通过锚集门', attempts }
}

/** 注册后复查：同类新样本必须被新判据拦下。 */
export function verifySameClassAfterRegistration(sample2, id) {
  const c = allCriteria().criteria.find((x) => x.id === id)
  if (!c) return { ok: false, detail: '新判据未在注册表中：' + id }
  const r = c.run(sample2.ctx)
  return { ok: !r.pass, detail: r.detail }
}

function main() {
  const asJson = process.argv.includes('--json')
  const sampleIdx = process.argv.indexOf('--sample')
  const sample = sampleIdx >= 0 ? JSON.parse(readFileSync(process.argv[sampleIdx + 1], 'utf8')) : NEW_SAMPLE
  const r = propose(sample, { register: !process.argv.includes('--dry-run') })
  const out = { ...r, sample: sample.name ?? null }
  if (asJson) { console.log(JSON.stringify(out, null, 2)); if (!r.ok) process.exitCode = 2; return }
  console.log('判据提案：' + (r.ok ? (r.registryVersion ? '已注册 ✓' : '可注册（dry-run）✓') : '未注册 ✗') + (r.ok ? '｜判据 ' + r.spec.id + '｜注册表版本 ' + (r.registryVersion ?? '未写入') : '｜' + r.reason))
  if (r.ok) console.log('  样本判定：' + (r.verdictOnSample.pass ? '放行' : '拦截') + '（' + r.verdictOnSample.detail + '）')
  for (const a of r.attempts ?? []) console.log('  ' + (a.ok ? '✓' : '✗') + ' ' + a.id + (a.ok ? '' : '：' + a.problems.join('；').slice(0, 140)))
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('propose-criteria.mjs')) main()
