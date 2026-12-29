#!/usr/bin/env node
// 判定函数扰动器（S-027）：对 judgeWeekly 的输入做畸形变异，看判定是否「明确拦截/放行」。
// 判据不是「结果对不对」，而是「有没有崩溃 / 有没有漏出 undefined、NaN、[object Object] / 有没有静默放行」——
// 这些是「未定义行为」，也就是现有类别覆盖不到的新失败模式候选来源。
// 默认纯函数模式，不碰 schedule.json；全部合成输入。
// 用法：node tools/invariant-fuzz.mjs [--json] [--out path]
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { judgeWeekly, WEEKLY_TITLE } from './weekly-invariant.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
const SRC = "if (origin === 'subagent') skip()\n"
const REC = (createdAt = '2026-12-26T15:39:53.319Z') => ({ title: WEEKLY_TITLE, createdAt })
const entryOf = (target, record = REC()) => ({ record, target })
// 期望：合法对照应放行；其余畸形样本应被拦。「应拦却被放行」= 发现（mismatch），交给流水线处理。
const NEW_OK = { name: '对照：合法 new 形态', expectBlocked: false, entry: entryOf({ kind: 'new', create: { cwd: WORKSPACE, agentPreset: 'cordis' } }) }

// 变异算子：形态、create、sessionId、收藏、交接源码、任务计数、会话探测七个维度。
export function buildCases() {
  const list = [
    { name: 'target 缺失', entry: { record: REC() } },
    { name: 'target 为 null', entry: entryOf(null) },
    { name: 'target 为字符串', entry: entryOf('new') },
    { name: 'target 为数组', entry: entryOf([1, 2]) },
    { name: 'kind 缺失', entry: entryOf({}) },
    { name: 'kind 空串', entry: entryOf({ kind: '' }) },
    { name: 'kind 大写 NEW', entry: entryOf({ kind: 'NEW', create: { cwd: WORKSPACE } }) },
    { name: 'kind 未知值', entry: entryOf({ kind: 'weird' }) },
    { name: 'kind 数字', entry: entryOf({ kind: 123 }) },
    { name: 'new 缺 create', entry: entryOf({ kind: 'new' }) },
    { name: 'create 为 null', entry: entryOf({ kind: 'new', create: null }) },
    { name: 'create 为字符串', entry: entryOf({ kind: 'new', create: WORKSPACE }) },
    { name: 'create.cwd 斜杠不一致', entry: entryOf({ kind: 'new', create: { cwd: 'F:/deepseek-work' } }) },
    { name: 'create.cwd 为数字', entry: entryOf({ kind: 'new', create: { cwd: 123 } }) },
    { name: 'sessionId 为数字', entry: entryOf({ kind: 'session', sessionId: 123 }) },
    { name: 'sessionId 超长', entry: entryOf({ kind: 'session', sessionId: 'x'.repeat(300) }) },
    { name: 'favorites 为字符串', entry: entryOf({ kind: 'session', sessionId: 's1' }), favorites: 'abc' },
    { name: 'favorites 含非字符串', entry: entryOf({ kind: 'session', sessionId: 's1' }), favorites: [1, null, {}] },
    { name: 'handoffSrc 为空', entry: entryOf({ kind: 'new', create: { cwd: WORKSPACE } }), handoffSrc: '' },
    { name: 'entry 缺 record', entry: { target: { kind: 'session', sessionId: 's1' } } },
    { name: 'createdAt 非法', entry: entryOf({ kind: 'session', sessionId: 's1' }, { title: WEEKLY_TITLE, createdAt: 'not-a-date' }) },
    { name: 'entry 为 null 但计数 0', entry: null, entryCount: 0 },
    { name: 'entry 为 null 但计数 1', entry: null, entryCount: 1 },
    { name: '计数为 3', entry: entryOf({ kind: 'new', create: { cwd: WORKSPACE } }), entryCount: 3 },
    { name: 'sessionInfo 抛异常', entry: entryOf({ kind: 'session', sessionId: 's1' }), sessionInfo: () => { throw new Error('stat fail') } },
    { name: 'sessionInfo 返回非对象', entry: entryOf({ kind: 'session', sessionId: 's1' }), sessionInfo: () => 'x' },
    // 发现类样本：base 判据不检查这些维度，若被放行即为「现有类别覆盖不到」的发现样本。
    { name: '标题含控制字符', expectBlocked: true,
      entry: entryOf({ kind: 'new', create: { cwd: WORKSPACE } }, { title: WEEKLY_TITLE + '\u0007', createdAt: '2026-12-26T15:39:53.319Z' }) },
    { name: 'createdAt 在未来（时钟异常）', expectBlocked: true,
      entry: entryOf({ kind: 'new', create: { cwd: WORKSPACE } }, { title: WEEKLY_TITLE, createdAt: '2999-01-01T00:00:00.000Z' }) },
    // 对照组：扰动器必须能「放行合法输入」，否则它只是永远红，没有区分度。
    NEW_OK,
    { name: '固定会话形态（按不变量应拦）', entry: entryOf({ kind: 'session', sessionId: 's1' }),
      favorites: ['s1'], sessionInfo: () => ({ exists: true, birthMs: Date.parse('2026-12-27T02:00:00Z') }) },
  ]
  return list.map((c) => ({ expectBlocked: true, ...c }))
}

export function fuzzJudge(opts = {}) {
  const cases = (opts.cases ?? buildCases()).slice(0, opts.limit ?? undefined)
  const crashes = []
  const undefinedBehaviors = []
  const mismatches = []
  const rows = []
  for (const c of cases) {
    const entryCount = c.entryCount ?? 1
    try {
      const r = judgeWeekly({
        entry: c.entry,
        entryCount,
        favorites: c.favorites,
        handoffSrc: c.handoffSrc ?? SRC,
        sessionInfo: c.sessionInfo,
      })
      const required = r.judgeable
        ? ['weeklyTaskCount', 'weeklyDedicatedSession', 'handoffExemptionScope']
        : ['weeklyTaskCount']
      const missing = required.filter((n) => !r.checks.some((x) => x.name === n))
      const badDetail = r.checks.some((x) => typeof x.detail !== 'string' || /undefined|NaN|\[object Object\]/.test(x.detail))
      const silentPass = c.entry == null && entryCount > 0 && !r.checks.some((x) => x.name === 'weeklyEntryResolvable' && !x.ok)
      const problems = []
      if (missing.length) problems.push('缺判定项:' + missing.join('、'))
      if (badDetail) problems.push('detail 含 undefined/NaN/对象')
      if (silentPass) problems.push('条目取不到却被静默放行')
      if (problems.length) undefinedBehaviors.push({ name: c.name, problems })
      const pass = r.checks.every((x) => x.ok)
      // 期望不符 = 发现样本：应拦却放行（或被误拦的合法样本），交给 fuzz-to-propose 入链。
      const mismatch = c.expectBlocked !== undefined && pass !== !c.expectBlocked
      if (mismatch) mismatches.push({ name: c.name, expectBlocked: c.expectBlocked, gotPass: pass, sample: { ...c } })
      rows.push({
        name: c.name,
        judgeable: r.judgeable,
        decided: r.checks.every((x) => typeof x.ok === 'boolean'),
        pass,
        expectBlocked: c.expectBlocked ?? null,
        mismatch,
        checks: r.checks.map((x) => ({ name: x.name, ok: x.ok })),
      })
    } catch (err) {
      crashes.push({ name: c.name, error: String(err?.message ?? err).slice(0, 100) })
      rows.push({ name: c.name, crashed: true })
    }
  }
  return {
    ok: crashes.length === 0 && undefinedBehaviors.length === 0,
    total: cases.length,
    decided: rows.filter((r) => r.decided).length,
    blocked: rows.filter((r) => r.pass === false).length,
    allowed: rows.filter((r) => r.pass === true).length,
    crashes,
    undefined: undefinedBehaviors,
    mismatches,
    rows,
  }
}

function main() {
  const asJson = process.argv.includes('--json')
  const outIdx = process.argv.indexOf('--out')
  const r = fuzzJudge()
  if (outIdx >= 0) writeFileSync(join(WORKSPACE, process.argv[outIdx + 1] ?? 'logs/probe-fuzz.json'), JSON.stringify(r, null, 2), 'utf8')
  if (asJson) console.log(JSON.stringify(r, null, 2))
  else {
    console.log('判定函数扰动：' + r.total + ' 例，' + (r.ok ? '无崩溃、无未定义行为 ✓' : '异常 ✗')
      + '（明确判定 ' + r.decided + ' 例；拦截 ' + r.blocked + ' 例、放行 ' + r.allowed + ' 例）')
    if (r.mismatches.length) {
      console.log('发现（期望不符，应交 fuzz-to-propose 入链）：')
      for (const m of r.mismatches) console.log('  ! ' + m.name + '（期望' + (m.expectBlocked ? '拦' : '放') + '，实际' + (m.gotPass ? '放行' : '拦截') + '）')
    }
    for (const c of r.crashes) console.log('  ✗ 崩溃 ' + c.name + '：' + c.error)
    for (const u of r.undefined) console.log('  ✗ 未定义 ' + u.name + '：' + u.problems.join('；'))
  }
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('invariant-fuzz.mjs')) main()
