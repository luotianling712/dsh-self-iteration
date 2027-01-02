#!/usr/bin/env node
// 主动自查自修：把每轮收尾该做的机检打包为一条命令，输出异常清单。
// 用法：node tools/proactive-self-check.mjs [--json]
// 只读用户数据；临时快照写入 logs/probe/ 并立即清理。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolve } from 'node:path'
// 门限单源（S-022 落地配套）：阈值只从 hub-limits 取，脚本里不得再写裸数字。
import { LIMITS } from './domains/hub/hub-limits.mjs'
import { PATTERNS } from './failure-pattern-probes.mjs'
import { WEEKLY_TITLE, judgeWeekly, defaultSessionInfo } from './weekly-invariant.mjs'
import { checkRegistryMeta } from './registry-meta.mjs'
import { runSelftest } from './probe-selftest.mjs'
import { fuzzJudge } from './invariant-fuzz.mjs'
import { validateQueue } from './class-candidates.mjs'
import { auditAnchors } from './anchor-gate.mjs'
import { processDiscoveries } from './fuzz-to-propose.mjs'
import { fuzzSamples, loadBaseline, scanSamples } from './baseline-discovery.mjs'
import { CORE_LIB } from './domains/hub/hub-metrics.mjs'
import { realInjection } from './domains/hub/hub-metrics.mjs'
import { detectCapabilities } from './runtime-capabilities.mjs'
import { crossCheck } from './multi-source.mjs'
import { checkExternalFixtures } from './fixture-check.mjs'
import { criteriaSelfDescription } from './criteria-metadata.mjs'
import { behaviorCheck } from './behavior.mjs'
import { runRuntimeProbes } from './runtime-probes.mjs'
import { replayAudit } from './replay.mjs'
import { recoveryAudit } from './recovery.mjs'
import { classifyReport } from './severity.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readProfile } from './profile.mjs'
import { readPreferences } from './preferences.mjs'
import { readBacktestReport, FALSE_POSITIVE_THRESHOLD } from './backtest.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'


const PATTERN_COUNT = PATTERNS.length

const W = WORKSPACE
const run = (file, args = [], cwd = W) => {
  // 薄包装只是转发；优先跑包内实现，避免工作区薄包装缺失时把 SyntaxError 的 stderr 当成 JSON 读。
  const impl = existsSync(join(CORE_LIB, file)) ? join(CORE_LIB, file) : join(W, 'tools', file)
  const r = spawnSync(process.execPath, [impl, ...args], { cwd, encoding: 'utf8' })
  return (r.stdout ?? '') + (r.stderr ?? '')
}

/** 跑一个绝对路径的外部脚本（记忆中枢的体检入口用）：跨插件调用只走 CLI，不 import 对方代码。 */
const runAbs = (impl, args = [], cwd = W) => {
  if (!impl || !existsSync(impl)) return ''
  const r = spawnSync(process.execPath, [impl, ...args], { cwd, encoding: 'utf8' })
  return (r.stdout ?? '') + (r.stderr ?? '')
}
const issues = []
const checks = []
const caps = detectCapabilities({ workspace: W })

// 域归属（owner）：机检里有四类指标，分属不同功能，目标不同，不能用一个门混判。
//   self        —— 自迭代自身：判据引擎、锚集、撤销、行为/运行域、发布门
//   memory-hub  —— 记忆中枢：索引容量、记忆体检、auto-write 分诊
//   workspace   —— 工作区资产：notes/skills/基线
//   host        —— 宿主调度：周任务绑定、自动交接豁免
// 只有 self 的失败才代表「自迭代未闭环」；其余越限是别的功能的事，如实报出但不冒充自迭代失败。
const OWNER = {
  lintErrors: 'memory-hub', lintWarnings: 'memory-hub', indexBytes: 'memory-hub', highSimilar: 'memory-hub',
  triagePlugin: 'memory-hub', triageUnknown: 'memory-hub', noZeroMargin: 'memory-hub', growthBudget: 'memory-hub',
  computerUseFact: 'memory-hub',
  skillExists: 'workspace', skillCurrent: 'workspace', baselineDiscovery: 'workspace',
  weeklyTaskCount: 'host', weeklyDedicatedSession: 'host', handoffExemptionScope: 'host',
  weeklyFreshSessionPerRun: 'host', weeklySessionProtected: 'host', weeklyJudgeFuzz: 'host',
}
const ownerOf = (name, fallback = 'self') => OWNER[name] ?? fallback

function check(name, ok, detail, owner) {
  const rec = { name, ok, detail, owner: owner ?? ownerOf(name) }
  checks.push(rec)
  if (!ok) issues.push(name + ': ' + detail)
}
/** 外部数据依赖不存在时标 n/a，不把「没装记忆中枢 / 无工作区基线」误判成检查失败。 */
function checkIf(group, name, ok, detail, owner) {
  const available = caps.groups[group] !== false
  if (!available) {
    checks.push({ name, ok: true, skipped: true, detail: 'n/a（缺少依赖：' + group + '）', owner: owner ?? ownerOf(name) })
    return
  }
  check(name, ok, detail, owner)
}

// 1. 记忆/笔记/skill 体检
// 体检实现归记忆中枢（2027-01-02 边界整理）：这里只调用对方的 hub-health CLI 并读结果，
// 不再自己算一份 —— 否则两个插件各有一套算法，结论会打架，且只装记忆中枢时质量门失守。
// 单次约 1.6 秒，机检里被多处消费；只采集一次并写缓存供后续复用。
const lintJsonText = caps.groups.memoryLint ? runAbs(caps.hubHealthCli, ['--json']) : ''
let lintJson = null
try { if (lintJsonText) lintJson = JSON.parse(lintJsonText.slice(lintJsonText.indexOf('{'))) } catch {}
const lintErrors = lintJson ? (lintJson.errors?.length ?? 0) : -1
const lintWarnings = lintJson ? (lintJson.warnings?.length ?? 0) : -1
// indexBytes 判的是「宿主注入预算」，口径必须是当前 cwd 真实注入涉及的索引全量
// （user 全套 + 本工作区 project 桶）。hub-health 的 indexBytesTotal 把别的 cwd 的 project 桶也累加，
// 多工作区用户必然虚高：本机实测 3 个桶合计 19608，当前工作区真实口径 18846（差 762）。
// lintShared 仍保留 lint 原值——multi-source 要用「全量 vs 全量」同量纲交叉，别混。
const realInj = caps.groups.memoryLint ? realInjection({ cwd: W }) : null
const indexBytes = realInj ? realInj.totalBytes : (lintJson ? (lintJson.indexBytesTotal ?? -1) : -1)
// 用完整对数，不用展示条数：文本只渲染前 12 条，拿它判门限（15）等于永不生效。
const highSimilar = lintJson ? (lintJson.duplicatePairTotal ?? lintJson.duplicatePairs?.length ?? 0) : 0
// 供子进程复用的 lint 形状（与 hub-metrics.runLint 返回值同构）
const lintShared = lintJson ? {
  indexBytes: lintJson.indexBytesTotal,
  indexChars: lintJson.indexCharsTotal,
  lintErrors,
  lintWarnings,
  activeMemories: lintJson.counts?.memories,
  highSimilar,
  rawTail: '',
} : null
checkIf('memoryLint', 'lintErrors', lintErrors === 0, 'errors=' + lintErrors)
checkIf('memoryLint', 'lintWarnings', lintWarnings <= LIMITS.warnings, 'warnings=' + lintWarnings + ' (≤' + LIMITS.warnings + ')')
checkIf('memoryLint', 'indexBytes', indexBytes > 0 && indexBytes <= LIMITS.indexBytes, 'indexBytes=' + indexBytes + ' (≤' + LIMITS.indexBytes + ')')
checkIf('memoryLint', 'highSimilar', highSimilar <= LIMITS.highSimilar, 'highSimilar=' + highSimilar + ' (≤' + LIMITS.highSimilar + ')')

// 2. 插件运行期分诊
const triageOut = caps.groups.triage ? run('plugin-issue-triage.mjs', ['--json']) : ''
let triage = null
try { if (triageOut) triage = JSON.parse(triageOut.slice(triageOut.indexOf('{'))) } catch {}
const plugin = triage?.buckets?.plugin ?? 0
const unknown = triage?.buckets?.unknown ?? 0
checkIf('triage', 'triagePlugin', plugin === 0, 'plugin=' + plugin)
checkIf('triage', 'triageUnknown', unknown <= LIMITS.unknown, 'unknown=' + unknown + ' (≤' + LIMITS.unknown + ')')

// 3. 基线护栏脚本语法与同刻自洽
const probeDir = join(W, 'logs', 'probe')
mkdirSync(probeDir, { recursive: true })
// lint 复用缓存：一次采集，多处消费（省下 3-4 次约 1.6 秒的重复扫描）
const lintCachePath = lintShared ? join(probeDir, 'selfcheck-lint.json') : ''
if (lintCachePath) { try { writeFileSync(lintCachePath, JSON.stringify({ lint: lintShared }), 'utf8') } catch {} }
if (caps.groups.baselineGuard) {
  const b = join(probeDir, 'selfcheck-b.json')
  const a = join(probeDir, 'selfcheck-a.json')
  try {
    // 基线护栏归记忆中枢（2027-01-02 边界整理）：调用对方 CLI，不自带实现。
    const gate = caps.hubBaselineCli
    const snap = (mode, out) => {
      const extra = lintCachePath ? ['--lint-cache', lintCachePath] : []
      const r = spawnSync(process.execPath, [gate, 'snapshot', mode, '--version', 'selfcheck', '--out', resolve(W, out), ...extra], { cwd: W, encoding: 'utf8' })
      if (r.status !== 0) throw new Error('snapshot ' + mode + ' failed: ' + String(r.stderr ?? '').slice(0, 100))
    }
    snap('--before', b)
    snap('--after', a)
    const cmp = JSON.parse(runAbs(gate, ['compare', resolve(W, b), resolve(W, a), '--dry-run']))
    check('baselineSelfCheck', cmp.publishable && cmp.display.total === 0,
      'publishable=' + cmp.publishable + ' display=' + cmp.display.total + ' errors=' + cmp.errors.join(';'))
  } finally {
    rmSync(b, { force: true })
    rmSync(a, { force: true })
  }
  } else {
    checkIf('baselineGuard', 'baselineSelfCheck', true, 'n/a')
  }

// 4. skill 口径一致性（现行 G0–G4，不得残留旧评分门）
const skillPath = join(homedir(), '.dsh', 'skills', 'memory-hub-release', 'SKILL.md')
const skill = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : ''
checkIf('weeklySkill', 'skillExists', skill.length > 0, skill.length > 0 ? 'exists' : 'missing ' + skillPath)
checkIf('weeklySkill', 'skillCurrent', skill.includes('G0–G5') && skill.includes('--changes')
  && !skill.includes('Δ总分>0') && !skill.includes('G8 满分修复门'),
  'current=' + skill.includes('G0–G5') + ' g5=' + skill.includes('--changes')
  + ' stale=' + (skill.includes('Δ总分>0') || skill.includes('G8 满分修复门')))

// 5. 周任务不变量（S-027）：判定抽成纯函数 tools/weekly-invariant.mjs，这里只负责读文件、喂输入、记账。
// 判定与 IO 分离后，矩阵与扰动器可以直接枚举判定函数，不必反复改写 schedule.json 再还原。
// 判据（原注释保留）：宿主首次投递把 new_once 归一为 session 并清掉 create；固定 sessionId 须落在
// --F-deepseek-work-- 桶、目录存在、会话创建晚于任务创建（容差 1h）；target=new 只校验 create.cwd。
try {
  if (caps.groups.weeklyInvariants) {
  const home = homedir()
  const schedPath = join(home, '.dsh', 'storages', 'schedule.json')
  const body = JSON.parse(readFileSync(schedPath, 'utf8'))
  const entries = Object.values(body.tables ?? {}).flatMap((t) => Object.values(t ?? {}))
  const titleOf = (x) => x?.record?.title ?? x?.title
  const entry = entries.find((x) => titleOf(x) === WEEKLY_TITLE) ?? null
  const entryCount = entries.filter((x) => titleOf(x) === WEEKLY_TITLE).length
  const favPath = join(home, '.dsh', 'storages', 'manage-session-favorites.json')
  const favorites = existsSync(favPath) ? (JSON.parse(readFileSync(favPath, 'utf8')).favoriteSessionIds ?? []) : []
  const handoffSrc = readFileSync(join(W, 'projects', 'dsh-memory-hub', 'packages', 'auto-handoff', 'lib', 'auto-handoff-host.js'), 'utf8')
  const verdict = judgeWeekly({
    entry, entryCount, favorites, handoffSrc,
    sessionInfo: (sid) => defaultSessionInfo(home, sid),
  })
  for (const c of verdict.checks) check(c.name, c.ok, c.detail)
  } else {
    checkIf('weeklyInvariants', 'scheduleInspectable', true, 'n/a')
  }
} catch (err) {
  check('scheduleInspectable', false, 'cannot evaluate weekly invariants: ' + String(err.message).slice(0, 80))
}

// 5b. 注册表元规则（S-027）：门限/分类/词根/机制面映射/检查项分类/正例模板 六张表的一致性。
//     目的是让「机制扩了、覆盖没跟上」当场变红，而不是等下一次事故。
try {
  const meta = checkRegistryMeta()
  check('registryMeta', meta.ok, meta.ok
    ? '注册表一致：' + meta.details.limits + ' 门限 / ' + meta.details.probes.length + ' 探测器 / ' + meta.details.checkClasses + ' 检查项分类'
    : meta.errors.join('；').slice(0, 180))
} catch (err) {
  check('registryMetaInspectable', false, 'cannot check registries: ' + String(err.message).slice(0, 80))
}

// 5c. 探测器合成回验（S-027）：七类各喂应红/应绿样本。判据失效当场暴露，不依赖真实故障才被发现。
try {
  const st = runSelftest()
  check('probeSelfTest', st.ok, st.ok
    ? st.total + ' 例合成样本全部符合期望'
    : st.rows.filter((r) => !r.hit).map((r) => r.class + '｜' + r.name).join('；').slice(0, 160))
} catch (err) {
  check('probeSelfTestInspectable', false, 'cannot run probe selftest: ' + String(err.message).slice(0, 80))
}

// 5d. 判定函数扰动（S-027）：畸形输入必须给出明确判定，不得崩溃或漏出 undefined/NaN/对象。
try {
  const fz = fuzzJudge()
  check('weeklyJudgeFuzz', fz.ok, fz.ok
    ? '畸形输入 ' + fz.total + ' 例均明确判定（拦截 ' + fz.blocked + '、放行 ' + fz.allowed + '，无崩溃）'
    : ('崩溃 ' + fz.crashes.length + ' 例：' + fz.crashes.slice(0, 3).map((c) => c.name).join('；')
      + '；未定义 ' + fz.undefined.length + ' 例：' + fz.undefined.slice(0, 3).map((c) => c.name).join('；')).slice(0, 160))
} catch (err) {
  check('weeklyJudgeFuzzInspectable', false, 'cannot fuzz judge: ' + String(err.message).slice(0, 80))
}

// 5e. 类别候选队列（S-027）：格式合法、adopted 必须有已注册探测器与正反样本；空队列视为正常（当前无候选）。
try {
  const q = validateQueue()
  const bad = q.adoptedButFailing.map((r) => r.id).concat(q.dupIds)
  check('classCandidates', q.ok, q.total === 0
    ? '队列为空（当前无新类别候选）'
    : ('候选 ' + q.total + ' 条（待闸门 ' + q.pending + '、已采纳 ' + q.adopted + '）'
      + (bad.length ? '；闸门不合格：' + bad.join('、') : '')))
} catch (err) {
  check('classCandidatesInspectable', false, 'cannot validate candidate queue: ' + String(err.message).slice(0, 80))
}

// 5f. 锚集审核（S-030）：历史锚期望 vs 全部判据（含自动注册的新类别判据）；锚集被改动即红。
try {
  const au = auditAnchors()
  check('anchorAudit', au.ok, au.ok
    ? '锚集 ' + au.total + ' 条与 ' + au.criteriaCount + ' 条判据一致（注册表 v' + au.registryVersion + '）'
    : ((au.problems ?? []).join('；') || ('锚集不符：' + (au.bad ?? []).map((b) => b.name).join('；'))).slice(0, 150))
} catch (err) {
  check('anchorAuditInspectable', false, 'cannot audit anchors: ' + String(err.message).slice(0, 80))
}

// 5g. 发现入链（S-032）：扰动器发现的「期望不符」样本必须能被提案链路处理（自动注册或落候选队列），dry-run 验证。
try {
  const d = processDiscoveries({ dryRun: true })
  const handled = d.results.filter((r) => r.outcome === 'registered' || r.outcome.startsWith('queued')).length
  check('discoveryIntake', handled === d.total, d.total === 0
    ? '扰动器当前无期望不符样本'
    : ('发现 ' + d.total + ' 条，可入链 ' + handled + ' 条（' + d.results.map((r) => r.outcome).join('/') + '）'))
} catch (err) {
  check('discoveryIntakeInspectable', false, 'cannot run discovery intake: ' + String(err.message).slice(0, 80))
}

// 5h. 行为基线发现（S-034）：基线必须新鲜；扫描出的「偏离且未覆盖」样本必须已被处理（不能挂着不管）。
try {
  const baseline = loadBaseline()
  if (!baseline) {
    checkIf('baselineGuard', 'baselineDiscovery', false, '基线缺失：先跑 `node tools\\baseline-discovery.mjs --collect`')
  } else {
    const ageDays = (Date.now() - Date.parse(baseline.collectedAt)) / 86400000
    const scan = scanSamples(fuzzSamples(), { baseline, dryRun: true })
    const pending = scan.results.filter((r) => r.outcome === 'would-propose')
    checkIf('baselineGuard', 'baselineDiscovery', ageDays <= 7 && pending.length === 0,
      '基线 ' + baseline.sampleCount + ' 采样、龄期 ' + ageDays.toFixed(1) + ' 天；扫描 ' + scan.total + ' 样本，待入链 ' + pending.length
      + (pending.length ? '：' + pending.map((p) => p.name).join('、').slice(0, 100) : '')
      + (ageDays > 7 ? '；基线超过 7 天需重采（--collect）' : ''))
  }
} catch (err) {
  check('baselineDiscoveryInspectable', false, 'cannot run baseline discovery: ' + String(err.message).slice(0, 80))
}
// 6b. 零余量告警（S-019 教训）：绝对值恰好等于上限时，任何一次正常新增都会撞线，判为异常。
//     这里只做「零余量」判定，增长趋势交由 growth-budget-check.mjs 的时序推演负责。
try {
  const zeroMargin = []
  if (highSimilar >= LIMITS.highSimilar) zeroMargin.push('highSimilar=' + highSimilar + '/' + LIMITS.highSimilar)
  if (lintWarnings >= LIMITS.warnings) zeroMargin.push('lintWarning=' + lintWarnings + '/' + LIMITS.warnings)
  if (indexBytes >= LIMITS.indexBytes) zeroMargin.push('indexBytes=' + indexBytes + '/' + LIMITS.indexBytes)
  checkIf('memoryLint', 'noZeroMargin', zeroMargin.length === 0,
    zeroMargin.length ? '零余量：' + zeroMargin.join('、') + '（正常新增即撞线）' : '关键指标均有余量')
} catch (err) {
  check('zeroMarginInspectable', false, 'cannot evaluate margins: ' + String(err.message).slice(0, 80))
}

// 6c. 增长预算时序推演：把「当刻达标但将来必撞」的资源算成撞线天数，60 天内即判异常。
try {
  if (caps.groups.growthBudget) {
  const g = spawnSync(process.execPath, [caps.hubGrowthCli], { cwd: W, encoding: 'utf8' })
  const out = (g.stdout ?? '') + (g.stderr ?? '')
  const nearRaw = /30 天内撞线：(\S+)/.exec(out)?.[1] ?? ''
  // 「无」是脚本的「没有撞线项」结论，不是一个资源名；原样当项名会产出「无 … 属已知待办」的误导文案。
  const near = nearRaw === '无' || nearRaw === '' ? '' : nearRaw
  // 已在台账「增长待办」登记的项视为已知待办，不再判失败；未登记的新项才算异常。
  // 判定只以台账正文为唯一来源，不写死白名单（硬编码已知项名单属隐性豁免，见 S-022 第七类）。
  const ledgerText = readFileSync(join(W, 'logs', 'plugin-runtime-issues.md'), 'utf8')
  const items = near ? near.split('、') : []
  const unregistered = items.filter((n2) => !ledgerText.includes(n2))
  checkIf('growthBudget', 'growthBudget', g.status === 0 || unregistered.length === 0,
    items.length === 0 ? '无 30 天内撞线项'
      : (unregistered.length === 0
        ? '30天内撞线：' + items.join('、') + '（均已登记台账增长待办，属已知待办）'
        : '未登记的新增长异常：' + unregistered.join('、'))
  )
  } else {
    checkIf('growthBudget', 'growthBudget', true, 'n/a')
  }
} catch (err) {
  check('growthInspectable', false, 'cannot run growth check: ' + String(err.message).slice(0, 80))
}

// 8. 失败模式分类学（S-022）：七类是「生成问题」的入口，任何一类失败即说明该类在当前状态下已出问题。
try {
  const probeExtra = lintCachePath ? ['--lint-cache', lintCachePath] : []
  const out = caps.groups.failurePatterns ? run('failure-pattern-probes.mjs', ['--json', ...probeExtra]) : ''
  let parsed = null
  try { parsed = JSON.parse(out.slice(out.indexOf('{'))) } catch {}
  const rows = parsed?.rows ?? []
  const failedIds = rows.filter((x) => !x.pass).map((x) => x.id + '→' + String(x.detail ?? '').slice(0, 60))
  checkIf('failurePatterns', 'failurePatterns', rows.length === PATTERN_COUNT && failedIds.length === 0,
    rows.length === 0 ? '探测器无输出（JSON 解析失败）'
      : (failedIds.length === 0 ? '七类通用探测器全部通过' : failedIds.join('；')))
} catch (err) {
  check('failurePatternsInspectable', false, 'cannot run probes: ' + String(err.message).slice(0, 80))
}

// 9. 不变量覆盖门自举（S-022）：正例必须通过、反例（缺不变量声明）必须被拦，否则门只是摆设。
try {
  const okOut = runAbs(caps.hubBaselineCli, ['invariants', '--changes', join('logs', 'baseline', 'invariants-template.json')])
  let okParsed = null
  try { okParsed = JSON.parse(okOut.slice(okOut.indexOf('{'))) } catch {}
  checkIf('baselineGuard', 'invariantGatePositive', okParsed?.ok === true,
    '正例 ' + (okParsed?.ok === true ? '通过' : '未通过：' + String(okParsed?.errors ?? okOut).slice(0, 100)))
  const negPath = join(probeDir, 'invariants-negative.json')
  writeFileSync(negPath, JSON.stringify({ touch: ['schedule'], mechanism: true, coverage: ['tools/invariant-matrix.mjs'] }), 'utf8')
  const negOut = runAbs(caps.hubBaselineCli, ['invariants', '--changes', negPath])
  let negParsed = null
  try { negParsed = JSON.parse(negOut.slice(negOut.indexOf('{'))) } catch {}
  rmSync(negPath, { force: true })
  const negMsg = (negParsed?.errors ?? []).join('；')
  checkIf('baselineGuard', 'invariantGateNegative', negParsed?.ok === false && /不变量/.test(negMsg),
    '反例 ' + (negParsed?.ok === false ? '被拦：' + negMsg.slice(0, 100) : '未被拦（门失效）'))
} catch (err) {
  check('invariantGateInspectable', false, 'cannot verify gate: ' + String(err.message).slice(0, 80))
}
// 7. 已知错误断言防复发记忆（project scope 落在项目桶目录，不在 _user）
const memRoot = join(homedir(), '.dsh', 'memory')
  const memFiles = []
  if (existsSync(memRoot)) {
    for (const dir of [memRoot, join(memRoot, '_user')]) {
      if (existsSync(dir)) memFiles.push(...readdirSync(dir).filter((f) => f.endsWith('.md')))
    }
    for (const dir of readdirSync(memRoot, { withFileTypes: true })) {
      if (dir.isDirectory() && dir.name.startsWith('--f-deepseek-work')) {
        const p = join(memRoot, dir.name)
        memFiles.push(...readdirSync(p).filter((f) => f.endsWith('.md')))
      }
    }
  }
checkIf('memoryLint', 'computerUseFact', memFiles.includes('computer-use-builtin-skill.md'),
     memFiles.includes('computer-use-builtin-skill.md') ? 'exists' : 'missing computer-use-builtin-skill.md')

// 10. 全功能补齐：多源交叉 / 外部 fixture / 判据自述 / 行为域 / 运行域 / 撤销回放 / 停机恢复
try {
  const cross = crossCheck(lintShared ? { lint: lintShared } : {})
  check('multiSourceCrossCheck', cross.ok, cross.ok
    ? '多源一致：' + cross.checks.map((c) => c.field + '=' + c.agreement).join('、')
    : '多源分歧（已入疑似误判台账）：' + cross.checks.filter((c) => !c.ok).map((c) => c.field).join('、'))
} catch (err) {
  check('multiSourceInspectable', false, 'cannot cross-check: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const fx = checkExternalFixtures()
  check('externalFixture', fx.ok, fx.ok ? fx.total + ' 例外部 fixture 第二意见一致' : fx.note)
} catch (err) {
  check('externalFixtureInspectable', false, 'cannot check fixtures: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const meta = criteriaSelfDescription()
  check('criteriaSelfDescription', true, meta.described + '/' + meta.total + ' 判据含自述；未自述降级 advisory：' + (meta.advisories.join('、') || '无'))
} catch (err) {
  check('criteriaSelfDescriptionInspectable', false, 'cannot read criteria metadata: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const beh = behaviorCheck()
  check('behaviorRepeatCorrection', beh.ok, beh.statement + '（结构化事件 ' + beh.events + ' 条）')
} catch (err) {
  check('behaviorInspectable', false, 'cannot check behavior: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const rp = runRuntimeProbes()
  check('runtimeProbeHealth', rp.ok, rp.ok
    ? '运行探针 ' + rp.active + ' 项正常（advisory，跳过 ' + rp.skipped + '）'
    : '运行探针异常：' + rp.problems.join('；'))
} catch (err) {
  check('runtimeProbeInspectable', false, 'cannot run probes: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const rep = replayAudit()
  check('replayAudit', rep.ok, rep.statement)
} catch (err) {
  check('replayInspectable', false, 'cannot replay revocations: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const rec = recoveryAudit()
  check('recoveryGate', rec.ok, rec.statement)
} catch (err) {
  check('recoveryInspectable', false, 'cannot check recovery: ' + String(err?.message ?? err).slice(0, 80))
}

// 11. 学习闭环：信号是否在积累、画像是否新鲜。没有信号就没有习惯学习，这一层缺失等于自迭代不具备学习能力。
try {
  const rawSignals = readSignals(300)
  const signals = rawSignals.filter(isValidSignal)
  const profile = readProfile()
  const recent = signals.filter((s) => Date.now() - Date.parse(s.at ?? 0) < 7 * 86400000).length
  if (!signals.length) {
    // 有效信号为 0 = 学习闭环未接通：不再用 recent >= 0 恒真或 skipped 掩盖。
    check('learningSignals', false, '有效信号 0 轮（原始 ' + rawSignals.length + ' 条，空轮/无会话 id 已过滤）')
    check('learningProfileFresh', false, '画像缺失：无有效信号，学习闭环未接通')
  } else {
    check('learningSignals', recent > 0, '近 7 天有效信号 ' + recent + ' 轮（累计有效 ' + signals.length + ' / 原始 ' + rawSignals.length + '）')
    if (signals.length >= 10) {
      const fresh = profile && (profile.turns ?? 0) > 0 && (Date.now() - Date.parse(profile.builtAt ?? 0) < 24 * 3600000)
      check('learningProfileFresh', fresh, profile
        ? '画像构建于 ' + String(profile.builtAt ?? '').slice(0, 16) + '，轮数 ' + (profile.turns ?? 0)
        : '画像缺失：先跑 profile.mjs 或用满 10 轮信号')
    } else {
      checks.push({ name: 'learningProfileFresh', ok: true, skipped: true, detail: 'n/a（有效信号不足 10 轮，暂不建画像）', owner: 'self' })
    }
  }
} catch (err) {
  check('learningInspectable', false, 'cannot inspect learning layer: ' + String(err?.message ?? err).slice(0, 80))
}

// 12. 偏好记忆层与离线回测：偏好条目存在且 active；回测验收「明确指令不被注入先澄清」。
try {
  const prefs = readPreferences()
  const active = prefs.filter((p) => p.status === 'active')
  check('learningPreferences', active.length > 0, '偏好条目 ' + active.length + ' 条 active（共 ' + prefs.length + ' 条）')
} catch (err) {
  check('learningPreferencesInspectable', false, 'cannot inspect preferences: ' + String(err?.message ?? err).slice(0, 80))
}
try {
  const bt = readBacktestReport()
  const ok = !!(bt && bt.ok && Number(bt.falsePositiveRate) <= FALSE_POSITIVE_THRESHOLD)
  check('learningBacktest', ok, bt
    ? '离线回测 ' + bt.total + ' 条：明确指令误触发 ' + bt.r2OnExplicitShort + ' 条（' + (Number(bt.falsePositiveRate) * 100).toFixed(1) + '% ≤5%），疑问误触发 ' + bt.r2OnQuestion + ' 条'
    : '回测报告缺失：先跑 backtest.mjs')
} catch (err) {
  check('learningBacktestInspectable', false, 'cannot inspect backtest: ' + String(err?.message ?? err).slice(0, 80))
}

const result = { ok: false, checkedAt: new Date().toISOString(), checks, issues }
result.severity = classifyReport(result)
// ok 只由「自迭代自己的 blocking」决定；归属别的功能的越限走 advisory，不算自迭代未闭环。
result.ok = result.severity.counts.blocking === 0
const otherOwnerAlerts = checks.filter((c) => !c.ok && !c.skipped && (c.owner ?? 'self') !== 'self').length
  + checks.filter((c) => !c.ok && c.name === 'failurePatterns' && /injectedCount|warnings|indexBytes|highSimilar/.test(String(c.detail ?? ''))).length
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
else {
  console.log('主动自查：' + (result.ok
    ? (otherOwnerAlerts ? '自迭代自身全部通过 ✓（另有 ' + otherOwnerAlerts + ' 项归属其他功能的告警）' : '全部通过 ✓')
    : '发现 ' + result.severity.counts.blocking + ' 项自迭代自身异常 ✗')
    + ` [blocking ${result.severity.counts.blocking} / advisory ${result.severity.counts.advisory} / n/a ${result.severity.counts.skipped}]`)
  for (const c of checks) console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + ' — ' + c.detail)
}
if (lintCachePath) { try { rmSync(lintCachePath, { force: true }) } catch {} }
// 退出码只反映「自迭代自己的 blocking」；归属别的功能的越限走 advisory，不阻止自迭代收尾。
if (result.severity.counts.blocking > 0) process.exitCode = 2




