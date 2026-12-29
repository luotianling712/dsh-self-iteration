// 不变量矩阵（S-021/S-027）：把判定函数当函数，枚举全部输入组合，验证输出符合期望。
// 输入空间（target 形态 × cwd × 收藏）不手写，由 schedule-space 从机制源码提取生成。
// 默认纯函数模式：直接调 weekly-invariant.judgeWeekly，不写 schedule.json，秒级（S-027 改造）。
// --e2e：额外抽 3 组关键形态做「写文件 → 跑自检 → 字节还原」的端到端校验（默认 30 组不再逐组 spawn 自检）。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inputSpace } from './schedule-space.mjs'
import { judgeWeekly, WEEKLY_TITLE } from './weekly-invariant.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()

const W = WORKSPACE
const HOME = homedir()
const SCHED = join(HOME, '.dsh', 'storages', 'schedule.json')
const FAV = join(HOME, '.dsh', 'storages', 'manage-session-favorites.json')
const HANDOFF_SRC = join(W, 'projects', 'dsh-memory-hub', 'packages', 'auto-handoff', 'lib', 'auto-handoff-host.js')
const FIXED = 'session-99903e91-2c25-415c-ac21-18a944289ab9'
const EXPECTED_CWD = WORKSPACE
// 只显示周任务判定相关的四项，避免把无关检查（weeklyJudgeFuzz 等）混进矩阵 detail。
const weeklyCheck = (x) => ['weeklyTaskCount', 'weeklyDedicatedSession', 'weeklyFreshSessionPerRun', 'weeklySessionProtected'].includes(x.name)

const EXPECT = (target) => target.kind === 'new' && target.create?.cwd === EXPECTED_CWD

export function matrixInputSpace() {
  const sp = inputSpace()
  return { ...sp, kinds: [...sp.kinds, 'none'] }
}

function buildCases(space) {
  const cases = []
  for (const kind of space.kinds) {
    for (const cwd of space.cwds) {
      for (const fav of space.favs) {
        const noneKind = kind === 'none'
        const target = noneKind ? {} : { kind }
        if (!noneKind && kind !== 'new' && kind !== 'this_session') target.sessionId = FIXED
        if (cwd !== 'none') target.create = { cwd, agentPreset: 'cordis' }
        cases.push({ kind, cwd, fav, target })
      }
    }
  }
  return cases
}

/** 纯函数矩阵：判定不碰用户文件，可全量枚举。 */
export function runMatrix(opts = {}) {
  const space = opts.space ?? matrixInputSpace()
  const handoffSrc = opts.handoffSrc ?? readFileSync(HANDOFF_SRC, 'utf8')
  // 合成会话探测：FIXED 视为「存在且出生晚于任务创建」，这样 new_once/session 分支的 dedicated 会真的被判定为满足，
  // 才能验证「即便 dedicated 通过、复用形态仍必须被 fresh/protected 拦」这一层。
  const sessionInfo = opts.sessionInfo ?? ((sid) => (sid === FIXED
    ? { exists: true, birthMs: Date.parse('2026-12-27T02:00:00Z') }
    : { exists: false, birthMs: Number.NaN }))
  const entryOf = (target) => ({ record: { title: WEEKLY_TITLE, createdAt: '2026-12-26T15:39:53.319Z' }, target })
  const rows = []
  let mismatch = 0
  for (const c of buildCases(space)) {
    const verdict = judgeWeekly({
      entry: entryOf(c.target),
      entryCount: 1,
      favorites: c.fav ? [FIXED] : [],
      handoffSrc,
      sessionInfo,
    })
    const pass = verdict.checks.every((x) => x.ok)
    const expected = EXPECT(c.target)
    const hit = pass === expected
    if (!hit) mismatch += 1
    rows.push({ ...c, pass, expected, hit, detail: verdict.checks.filter(weeklyCheck).map((x) => x.name + (x.ok ? '✓' : '✗')).join(' ') })
  }
  return { ok: mismatch === 0, total: rows.length, mismatch, rows, space }
}

/** 端到端抽查：写 schedule.json 的真值 → 跑自检 → 字节还原。用于确认纯函数结论与真实链路一致。 */
function runMatrixE2E(space, picks = 3) {
  const bak = { sched: readFileSync(SCHED, 'utf8'), fav: existsSync(FAV) ? readFileSync(FAV, 'utf8') : null }
  const restore = () => {
    writeFileSync(SCHED, bak.sched, 'utf8')
    if (bak.fav !== null) writeFileSync(FAV, bak.fav, 'utf8')
  }
  const selfCheck = () => {
    const r = spawnSync(process.execPath, [join(W, 'tools', 'proactive-self-check.mjs'), '--json'], { cwd: W, encoding: 'utf8' })
    const out = (r.stdout ?? '') + (r.stderr ?? '')
    let parsed = null
    try { parsed = JSON.parse(out.slice(out.indexOf('{'))) } catch {}
    return { ok: r.status === 0, checks: parsed?.checks ?? [] }
  }
  const applyTarget = (target, favsHasFixed) => {
    const j = JSON.parse(bak.sched)
    for (const t of Object.values(j.tables ?? {})) {
      for (const e of Object.values(t ?? {})) if (e?.record?.title === WEEKLY_TITLE) e.target = target
    }
    writeFileSync(SCHED, JSON.stringify(j, null, 2), 'utf8')
    if (bak.fav !== null) {
      const fj = JSON.parse(bak.fav)
      fj.favoriteSessionIds = favsHasFixed
        ? [...new Set([...(fj.favoriteSessionIds ?? []), FIXED])]
        : (fj.favoriteSessionIds ?? []).filter((x) => x !== FIXED)
      writeFileSync(FAV, JSON.stringify(fj, null, 2), 'utf8')
    }
  }
  const samples = [
    { name: 'new+cwd 正确', target: { kind: 'new', create: { cwd: EXPECTED_CWD, agentPreset: 'cordis' } }, fav: true },
    { name: 'kind=session（应拦）', target: { kind: 'session', sessionId: FIXED }, fav: true },
    { name: 'target 无 kind（应拦）', target: {}, fav: false },
  ].slice(0, picks)
  const rows = []
  let bad = 0
  try {
    for (const s of samples) {
      applyTarget(s.target, s.fav)
      const r = selfCheck()
      const expected = EXPECT(s.target)
      const hit = r.ok === expected
      if (!hit) bad += 1
      rows.push({ ...s, pass: r.ok, expected, hit, detail: r.checks.filter(weeklyCheck).map((x) => x.name + (x.ok ? '✓' : '✗')).join(' ') })
    }
  } finally {
    restore()
  }
  const after = selfCheck()
  return { ok: bad === 0 && after.ok, bad, rows, restoredOk: after.ok }
}

function main() {
  const space = matrixInputSpace()
  const m = runMatrix({ space })
  for (const r of m.rows) {
    console.log((r.hit ? 'PASS ' : 'FAIL ') + ('kind=' + r.kind).padEnd(18) + ('cwd=' + r.cwd).padEnd(22)
      + ('fav=' + r.fav).padEnd(9) + ' 判定=' + (r.pass ? '放行' : '拦截') + ' 期望=' + (r.expected ? '放行' : '拦截')
      + ' | ' + r.detail)
  }
  console.log('\n== 不变量矩阵（纯函数）：' + (m.total - m.mismatch) + '/' + m.total + ' 组合符合期望 ==')
  console.log('输入空间来源：' + JSON.stringify(space.source))
  const out = { ranAt: new Date().toISOString(), mode: 'pure', inputSpace: space, total: m.total, mismatch: m.mismatch, rows: m.rows }
  if (process.argv.includes('--e2e')) {
    const e = runMatrixE2E(space)
    console.log('\n== 端到端抽查：' + (e.rows.length - e.bad) + '/' + e.rows.length + ' ==')
    for (const r of e.rows) console.log((r.hit ? 'PASS ' : 'FAIL ') + r.name + ' | 自检=' + (r.pass ? '放行' : '拦截') + ' | ' + r.detail)
    console.log('恢复后状态：' + (e.restoredOk ? '全绿 ✓' : '异常 ✗'))
    out.e2e = e
    if (!e.ok) process.exitCode = 2
  }
  writeFileSync(join(W, 'logs', 'self-iteration-test-20261227', 'invariant-matrix-result.json'), JSON.stringify(out, null, 2), 'utf8')
  if (!m.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('invariant-matrix.mjs')) main()
