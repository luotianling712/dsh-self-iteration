#!/usr/bin/env node
// 周任务不变量判定（S-027）：把「判定」从「读文件 + spawn 自检」里抽出来，做成纯函数。
// 好处：矩阵与扰动器可以直接枚举判定函数的输入空间，不必反复改写 schedule.json 再还原（消除共享状态风险），
// 也能对畸形输入做 fuzz，看判定是「明确拦截」还是「崩溃/未定义」。
// 判定只依赖传入参数：entry（调度任务条目）、entryCount、favorites、handoffSrc、sessionInfo（会话目录探测）。
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()

export const WEEKLY_TITLE = '每周自巡检记忆中枢'
export const EXPECTED_CWD = WORKSPACE
// 交接插件源码里的证据：只豁免 subagent，未豁免定时会话。
export const HANDOFF_SRC_DEFAULT = process.env.DSH_SELF_ITERATION_HANDOFF_SRC || ''

/** 会话目录探测默认实现：只查当前工作区对应的会话桶，不按命名字段猜其它桶。 */
export function defaultSessionInfo(home, sid) {
  if (!sid) return { exists: false, birthMs: Number.NaN }
  const dir = join(home, '.dsh', 'sessions', '--F-deepseek-work--', sid)
  if (!existsSync(dir)) return { exists: false, birthMs: Number.NaN }
  try { return { exists: true, birthMs: statSync(dir).birthtimeMs } } catch { return { exists: true, birthMs: Number.NaN } }
}

/**
 * 判定入口。返回 {checks:[{name,ok,detail}], judgeable, invariants}。
 * 不吞异常：畸形输入暴露为抛出，由调用方（自检/扰动器）决定怎么记账——扰动器把抛出记成「未定义行为」。
 */
export function judgeWeekly(opts = {}) {
  const {
    entry = null,
    entryCount = 0,
    favorites = [],
    handoffSrc = '',
    sessionInfo = () => ({ exists: false, birthMs: Number.NaN }),
    expectedCwd = EXPECTED_CWD,
  } = opts
  const checks = []
  const titleOf = (x) => x?.record?.title ?? x?.title
  const countOk = entryCount === 1
  checks.push({ name: 'weeklyTaskCount', ok: countOk, detail: 'count=' + entryCount })
  if (!entry) {
    // 「计数说有任务、却取不到条目」不能悄悄放行：显式记一条失败，交给调用方记账。
    if (entryCount > 0) checks.push({ name: 'weeklyEntryResolvable', ok: false, detail: 'count=' + entryCount + ' 但取不到任务条目' })
    return { checks, judgeable: false, invariants: { title: null } }
  }

  const record = entry?.record ?? entry
  const target = entry?.target ?? {}
  // 形态必须是显式字符串；缺失/非字符串一律视为 none（损坏形态），不让它悄悄等价于 new。
  const kind = typeof target?.kind === 'string' && target.kind ? target.kind : 'none'
  const sid = typeof target?.sessionId === 'string' ? target.sessionId : ''
  const createdAtMs = Date.parse(record?.createdAt ?? entry?.createdAt ?? '')
  // 会话探测是外部注入的副作用函数，抛异常时按「目录不存在」处理，不让判定本身崩。
  let info = {}
  try { info = typeof sessionInfo === 'function' ? (sessionInfo(sid) ?? {}) : {} } catch { info = { exists: false, birthMs: Number.NaN } }
  const inWorkspace = !!sid && !!info.exists
  const birthMs = Number.isFinite(info.birthMs) ? info.birthMs : Number.NaN
  // 允许 1 小时时差；任务先建、会话在首次投递时创建，正常会远晚于 createdAt。
  const birthOk = !Number.isFinite(createdAtMs) || !Number.isFinite(birthMs) || birthMs >= createdAtMs - 3600000
  const createCwd = target?.create && typeof target.create === 'object' ? (target.create.cwd ?? '') : ''
  const freshEachRun = kind === 'new' && createCwd === expectedCwd
  const dedicated = freshEachRun || ((kind === 'new_once' || kind === 'session') && inWorkspace && birthOk)
  checks.push({
    name: 'weeklyDedicatedSession',
    ok: dedicated,
    detail: 'kind=' + kind + ' session=' + (sid || 'none')
      + ' cwd=' + (createCwd || 'none')
      + ' bucket=' + (inWorkspace ? 'work' : (sid ? 'other' : 'n/a'))
      + ' birth=' + (Number.isFinite(birthMs) ? new Date(birthMs).toISOString() : 'unknown')
      + ' createdAt=' + (Number.isFinite(createdAtMs) ? new Date(createdAtMs).toISOString() : 'unknown'),
  })

  // 交接豁免范围：从插件源码推导，不靠配置字段。源码读不到即判定失效（不是放行）。
  const srcLoaded = typeof handoffSrc === 'string' && handoffSrc.length > 0
  const hasSubagentOnlyExemption = /origin === 'subagent'/.test(handoffSrc ?? '')
  const scheduleExempted = /origin === 'schedule'|scheduledSession|isScheduled/.test(handoffSrc ?? '')
  checks.push({
    name: 'handoffExemptionScope',
    ok: srcLoaded,
    detail: 'srcLoaded=' + srcLoaded + ' subagentOnly=' + hasSubagentOnlyExemption + ' scheduleExempt=' + scheduleExempted
      + (scheduleExempted ? '（插件已豁免定时会话，可评估改回固定会话）' : '（定时会话未豁免，固定会话必受交接约束）'),
  })
  if (srcLoaded && !scheduleExempted) {
    checks.push({
      name: 'weeklyFreshSessionPerRun',
      ok: kind === 'new',
      detail: 'kind=' + kind + (kind === 'new' ? '（每次新建，无累积）' : '（复用会话，上下文累积将触发交接脱钩）'),
    })
  }

  // 清理保护：kind=new 无固定会话，判为不适用（显式记录，不静默跳过）。
  let protectedOk = true
  let protectedDetail = 'kind=new 一次性会话，无固定会话需保护（不适用）'
  if (kind !== 'new') {
    const favs = Array.isArray(favorites) ? favorites : []
    protectedOk = !!sid && favs.includes(sid)
    protectedDetail = 'target=' + (sid || 'none') + ' favorited=' + protectedOk
  }
  checks.push({ name: 'weeklySessionProtected', ok: protectedOk, detail: protectedDetail })

  return { checks, judgeable: true, invariants: { title: titleOf(entry), kind, sid, createCwd, freshEachRun, dedicated, expectedCwd } }
}
