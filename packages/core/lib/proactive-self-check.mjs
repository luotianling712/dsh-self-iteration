#!/usr/bin/env node
// 主动自查自修：把每轮收尾该做的机检打包为一条命令，输出异常清单。
// 用法：node tools/proactive-self-check.mjs [--json]
// 只读用户数据；临时快照写入 logs/probe/ 并立即清理。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
// 门限单源（S-022 落地配套）：阈值只从 hub-limits 取，脚本里不得再写裸数字。
import { LIMITS } from './hub-limits.mjs'
import { PATTERNS } from './failure-pattern-probes.mjs'
import { WEEKLY_TITLE, judgeWeekly, defaultSessionInfo } from './weekly-invariant.mjs'
import { checkRegistryMeta } from './registry-meta.mjs'
import { runSelftest } from './probe-selftest.mjs'
import { fuzzJudge } from './invariant-fuzz.mjs'
import { validateQueue } from './class-candidates.mjs'
import { auditAnchors } from './anchor-gate.mjs'
import { processDiscoveries } from './fuzz-to-propose.mjs'
import { fuzzSamples, loadBaseline, scanSamples } from './baseline-discovery.mjs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()

const PATTERN_COUNT = PATTERNS.length

const W = WORKSPACE
const run = (file, args = [], cwd = W) => {
  const r = spawnSync(process.execPath, [join(W, 'tools', file), ...args], { cwd, encoding: 'utf8' })
  return (r.stdout ?? '') + (r.stderr ?? '')
}
const issues = []
const checks = []

function check(name, ok, detail) {
  checks.push({ name, ok, detail })
  if (!ok) issues.push(name + ': ' + detail)
}

// 1. 记忆/笔记/skill 体检
const lint = run('memory-lint.mjs')
const lintErrors = +(/错误 (\d+)(?: 项|:)/.exec(lint)?.[1] ?? -1)
const lintWarnings = +/警告 (\d+)/.exec(lint)?.[1] ?? -1
const indexBytes = +/索引 (\d+) B/.exec(lint)?.[1] ?? -1
const simStart = lint.indexOf('-- 高相似对')
const highSimilar = simStart < 0 ? 0 : lint.slice(simStart).split(/\r?\n/).filter((l) => /containment \d/.test(l)).length
check('lintErrors', lintErrors === 0, 'errors=' + lintErrors)
check('lintWarnings', lintWarnings <= LIMITS.warnings, 'warnings=' + lintWarnings + ' (≤' + LIMITS.warnings + ')')
check('indexBytes', indexBytes > 0 && indexBytes <= LIMITS.indexBytes, 'indexBytes=' + indexBytes + ' (≤' + LIMITS.indexBytes + ')')
check('highSimilar', highSimilar <= LIMITS.highSimilar, 'highSimilar=' + highSimilar + ' (≤' + LIMITS.highSimilar + ')')

// 2. 插件运行期分诊
const triage = JSON.parse(run('plugin-issue-triage.mjs', ['--json']))
const plugin = triage.buckets.plugin ?? 0
const unknown = triage.buckets.unknown ?? 0
check('triagePlugin', plugin === 0, 'plugin=' + plugin)
check('triageUnknown', unknown <= LIMITS.unknown, 'unknown=' + unknown + ' (≤' + LIMITS.unknown + ')')

// 3. 基线护栏脚本语法与同刻自洽
const probeDir = join(W, 'logs', 'probe')
mkdirSync(probeDir, { recursive: true })
const b = join(probeDir, 'selfcheck-b.json')
const a = join(probeDir, 'selfcheck-a.json')
try {
  run('hub-baseline-check.mjs', ['snapshot', '--before', '--version', 'selfcheck', '--out', b])
  run('hub-baseline-check.mjs', ['snapshot', '--after', '--version', 'selfcheck', '--out', a])
  const cmp = JSON.parse(run('hub-baseline-check.mjs', ['compare', b, a, '--dry-run']))
  check('baselineSelfCheck', cmp.publishable && cmp.display.total === 0,
    'publishable=' + cmp.publishable + ' display=' + cmp.display.total + ' errors=' + cmp.errors.join(';'))
} finally {
  rmSync(b, { force: true })
  rmSync(a, { force: true })
}

// 4. skill 口径一致性（现行 G0–G4，不得残留旧评分门）
const skillPath = join(homedir(), '.dsh', 'skills', 'memory-hub-release', 'SKILL.md')
const skill = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : ''
check('skillExists', skill.length > 0, skill.length > 0 ? 'exists' : 'missing ' + skillPath)
check('skillCurrent', skill.includes('G0–G5') && skill.includes('--changes')
  && !skill.includes('Δ总分>0') && !skill.includes('G8 满分修复门'),
  'current=' + skill.includes('G0–G5') + ' g5=' + skill.includes('--changes')
  + ' stale=' + (skill.includes('Δ总分>0') || skill.includes('G8 满分修复门')))

// 5. 周任务不变量（S-027）：判定抽成纯函数 tools/weekly-invariant.mjs，这里只负责读文件、喂输入、记账。
// 判定与 IO 分离后，矩阵与扰动器可以直接枚举判定函数，不必反复改写 schedule.json 再还原。
// 判据（原注释保留）：宿主首次投递把 new_once 归一为 session 并清掉 create；固定 sessionId 须落在
// --F-deepseek-work-- 桶、目录存在、会话创建晚于任务创建（容差 1h）；target=new 只校验 create.cwd。
try {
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
    check('baselineDiscovery', false, '基线缺失：先跑 `node tools\\baseline-discovery.mjs --collect`')
  } else {
    const ageDays = (Date.now() - Date.parse(baseline.collectedAt)) / 86400000
    const scan = scanSamples(fuzzSamples(), { baseline, dryRun: true })
    const pending = scan.results.filter((r) => r.outcome === 'would-propose')
    check('baselineDiscovery', ageDays <= 7 && pending.length === 0,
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
  check('noZeroMargin', zeroMargin.length === 0,
    zeroMargin.length ? '零余量：' + zeroMargin.join('、') + '（正常新增即撞线）' : '关键指标均有余量')
} catch (err) {
  check('zeroMarginInspectable', false, 'cannot evaluate margins: ' + String(err.message).slice(0, 80))
}

// 6c. 增长预算时序推演：把「当刻达标但将来必撞」的资源算成撞线天数，60 天内即判异常。
try {
  const g = spawnSync(process.execPath, [join(W, 'tools', 'growth-budget-check.mjs')], { cwd: W, encoding: 'utf8' })
  const out = (g.stdout ?? '') + (g.stderr ?? '')
  const nearRaw = /30 天内撞线：(\S+)/.exec(out)?.[1] ?? ''
  // 「无」是脚本的「没有撞线项」结论，不是一个资源名；原样当项名会产出「无 … 属已知待办」的误导文案。
  const near = nearRaw === '无' || nearRaw === '' ? '' : nearRaw
  // 已在台账「增长待办」登记的项视为已知待办，不再判失败；未登记的新项才算异常。
  // 判定只以台账正文为唯一来源，不写死白名单（硬编码已知项名单属隐性豁免，见 S-022 第七类）。
  const ledgerText = readFileSync(join(W, 'logs', 'plugin-runtime-issues.md'), 'utf8')
  const items = near ? near.split('、') : []
  const unregistered = items.filter((n2) => !ledgerText.includes(n2))
  check('growthBudget', g.status === 0 || unregistered.length === 0,
    items.length === 0 ? '无 30 天内撞线项'
      : (unregistered.length === 0
        ? '30天内撞线：' + items.join('、') + '（均已登记台账增长待办，属已知待办）'
        : '未登记的新增长异常：' + unregistered.join('、'))
  )
} catch (err) {
  check('growthInspectable', false, 'cannot run growth check: ' + String(err.message).slice(0, 80))
}

// 8. 失败模式分类学（S-022）：七类是「生成问题」的入口，任何一类失败即说明该类在当前状态下已出问题。
try {
  const out = run('failure-pattern-probes.mjs', ['--json'])
  let parsed = null
  try { parsed = JSON.parse(out.slice(out.indexOf('{'))) } catch {}
  const rows = parsed?.rows ?? []
  const failedIds = rows.filter((x) => !x.pass).map((x) => x.id + '→' + String(x.detail ?? '').slice(0, 60))
  check('failurePatterns', rows.length === PATTERN_COUNT && failedIds.length === 0,
    rows.length === 0 ? '探测器无输出（JSON 解析失败）'
      : (failedIds.length === 0 ? '七类通用探测器全部通过' : failedIds.join('；')))
} catch (err) {
  check('failurePatternsInspectable', false, 'cannot run probes: ' + String(err.message).slice(0, 80))
}

// 9. 不变量覆盖门自举（S-022）：正例必须通过、反例（缺不变量声明）必须被拦，否则门只是摆设。
try {
  const okOut = run('hub-baseline-check.mjs', ['invariants', '--changes', join('logs', 'baseline', 'invariants-template.json')])
  let okParsed = null
  try { okParsed = JSON.parse(okOut.slice(okOut.indexOf('{'))) } catch {}
  check('invariantGatePositive', okParsed?.ok === true,
    '正例 ' + (okParsed?.ok === true ? '通过' : '未通过：' + String(okParsed?.errors ?? okOut).slice(0, 100)))
  const negPath = join(probeDir, 'invariants-negative.json')
  writeFileSync(negPath, JSON.stringify({ touch: ['schedule'], mechanism: true, coverage: ['tools/invariant-matrix.mjs'] }), 'utf8')
  const negOut = run('hub-baseline-check.mjs', ['invariants', '--changes', negPath])
  let negParsed = null
  try { negParsed = JSON.parse(negOut.slice(negOut.indexOf('{'))) } catch {}
  rmSync(negPath, { force: true })
  const negMsg = (negParsed?.errors ?? []).join('；')
  check('invariantGateNegative', negParsed?.ok === false && /不变量/.test(negMsg),
    '反例 ' + (negParsed?.ok === false ? '被拦：' + negMsg.slice(0, 100) : '未被拦（门失效）'))
} catch (err) {
  check('invariantGateInspectable', false, 'cannot verify gate: ' + String(err.message).slice(0, 80))
}
// 7. 已知错误断言防复发记忆（project scope 落在项目桶目录，不在 _user）
const memRoot = join(homedir(), '.dsh', 'memory')
const memFiles = []
for (const dir of [memRoot, join(memRoot, '_user')]) {
  if (existsSync(dir)) memFiles.push(...readdirSync(dir).filter((f) => f.endsWith('.md')))
}
for (const dir of readdirSync(memRoot, { withFileTypes: true })) {
  if (dir.isDirectory() && dir.name.startsWith('--f-deepseek-work')) {
    const p = join(memRoot, dir.name)
    memFiles.push(...readdirSync(p).filter((f) => f.endsWith('.md')))
  }
}
check('computerUseFact', memFiles.includes('computer-use-builtin-skill.md'),
    memFiles.includes('computer-use-builtin-skill.md') ? 'exists' : 'missing computer-use-builtin-skill.md')

const result = { ok: issues.length === 0, checkedAt: new Date().toISOString(), checks, issues }
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
else {
  console.log('主动自查：' + (result.ok ? '全部通过 ✓' : '发现 ' + issues.length + ' 项异常 ✗'))
  for (const c of checks) console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + ' — ' + c.detail)
}
if (issues.length > 0) process.exitCode = 2
