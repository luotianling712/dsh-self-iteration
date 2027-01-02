#!/usr/bin/env node
// 自愈运行时：发现 → 诊断 → 修复 → 验证 → 学习。
// 发现来自六域探针（runtime/config/memory/plugins/behavior/external）、数据健康检查、行为信号与指纹；
// 修复只做白名单里的可逆动作（先备份、再应用、再验证，失败自动回滚）；每次动作写 actions.jsonl，
// 失败/停用规则写 reflections.jsonl，沉淀候选写 rule-candidates.jsonl，并生成运行报告。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { DATA_DIR } from './data-dir.mjs'
import { REPO_ROOT, WORKSPACE, hostCoreFingerprint } from './domains/hub/hub-metrics.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readProfile, buildProfile, readCorrections, isMisjudgedCorrection } from './profile.mjs'
import { readEffectReport, evaluateEffects } from './effects.mjs'
import { readPreferences, bootstrapPreferences } from './preferences.mjs'
import { readBacktestReport, runBacktest } from './backtest.mjs'
import { scoreBenchmark, archiveVersion, adoptBest, readArchive } from './benchmark.mjs'
import { collectProbes, readProbes } from './probes.mjs'
import { checkInvariants, readInvariants } from './invariants.mjs'
import { detectDataRoot, restoreFromMirror, verifyRestored } from './data-root.mjs'
import { inspectProfile } from './profile-integrity.mjs'
import { recordAdjudication } from './adjudication.mjs'
import { detectVanished } from './resource-baseline.mjs'

const ACTIONS = join(DATA_DIR, 'actions.jsonl')
const REFLECTIONS = join(DATA_DIR, 'reflections.jsonl')
const BACKUPS = join(DATA_DIR, 'backups')
const QUARANTINE = join(DATA_DIR, 'signals.quarantine.jsonl')
const CLOSEOUT = join(DATA_DIR, 'closeout.jsonl')
const CANDIDATES = join(DATA_DIR, 'rule-candidates.jsonl')
const nowIso = () => new Date().toISOString()

// BOM 检查（2027-01-02）：带 UTF-8 BOM 的 JSON 会让 JSON.parse 直接抛
// `Unexpected token '﻿'`，整个插件加载失败（memory-hub 的 package.json 就是这样挂的）。
// 写入方多是 PowerShell 5.1 的 `Set-Content -Encoding UTF8`（它默认加 BOM）。去 BOM 是无损的。
const BOM_EXT = /\.(json|js|mjs|cjs|yml|yaml)$/
function bomRoots() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return [
    process.env.DSH_SELF_ITERATION_INSTALL_ROOT || join(home, 'profiles', 'desktop', 'node_modules', 'dsh-self-iteration'),
    REPO_ROOT,
  ].filter((r, i, a) => r && a.indexOf(r) === i)
}
/** 扫描目录里的 BOM 文件（深度受限，跳过依赖目录，避免拖慢巡检）。 */
export function scanBom(root, { maxFiles = 3000, maxHits = 100 } = {}) {
  const hits = []
  let seen = 0
  const walk = (dir, depth) => {
    if (depth > 6 || hits.length >= maxHits || seen >= maxFiles) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (hits.length >= maxHits || seen >= maxFiles) return
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git') continue
        walk(p, depth + 1)
        continue
      }
      if (!BOM_EXT.test(e.name)) continue
      seen += 1
      try {
        const buf = readFileSync(p)
        if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) hits.push(p)
      } catch {}
    }
  }
  try { walk(root, 0) } catch {}
  return hits
}

function readCloseout() {
  try {
    const lines = readFileSync(CLOSEOUT, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    return lines.length ? JSON.parse(lines[lines.length - 1]) : null
  } catch { return null }
}
export function readReflections() {
  if (!existsSync(REFLECTIONS)) return []
  const out = []
  for (const l of readFileSync(REFLECTIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}
export function readActions() {
  if (!existsSync(ACTIONS)) return []
  const out = []
  for (const l of readFileSync(ACTIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}

/** 发现 + 诊断：六域探针 + 数据健康 + 行为/基线候选，每条带证据与根因假设。 */
export function discover(opts = {}) {
  const out = []
  const probes = opts.probes ?? readProbes() ?? collectProbes()
  const raw = opts.signals ?? readSignals(2000)
  const valid = raw.filter(isValidSignal)
  const profile = opts.profile ?? readProfile()
  const effects = opts.effects ?? readEffectReport()
  const bt = opts.backtest ?? readBacktestReport()
  const prefs = opts.preferences ?? readPreferences()
  const lastSigAt = valid.length ? Date.parse(valid[valid.length - 1].at) : 0

  const bad = raw.filter((s) => !isValidSignal(s))
  if (bad.length) out.push({ id: 'dirty-signals', kind: 'data-health', severity: 'medium', title: `signals.jsonl 有 ${bad.length} 条无效记录（空轮/无会话 id）`, evidence: `invalid=${bad.length} valid=${valid.length}`, rootCause: '历史脏数据或外部脚本写入；isValidSignal 过滤后仍留在文件里', autoFixable: true, fixer: 'quarantine-signals' })
  if (valid.length && (!profile || !(profile.turns > 0))) out.push({ id: 'profile-missing', kind: 'data-health', severity: 'medium', title: '有有效信号但没有画像', evidence: `validSignals=${valid.length}`, rootCause: '画像未生成或 turns=0', autoFixable: true, fixer: 'rebuild-profile' })
  // 正常节流重建（每5轮/10分钟）不算异常；只有超过24小时未更新才算 stale。
  else if (valid.length && profile && Date.now() - Date.parse(profile.builtAt ?? 0) > 86400000) out.push({ id: 'profile-stale', kind: 'data-health', severity: 'low', title: '画像超过24小时未重建', evidence: `builtAt=${profile.builtAt}`, rootCause: '节流重建未执行', autoFixable: true, fixer: 'rebuild-profile' })
  if (valid.length && (!effects || (Date.now() - Date.parse(effects.at ?? 0) > 86400000))) out.push({ id: 'effects-stale', kind: 'data-health', severity: 'low', title: '效果报告超过24小时未更新', evidence: `effectsAt=${effects?.at ?? 'missing'}`, rootCause: '效果评估未执行', autoFixable: true, fixer: 'refresh-effects' })
  if (!prefs.some((p) => p.status === 'active')) out.push({ id: 'preferences-missing', kind: 'data-health', severity: 'medium', title: '偏好层没有 active 条目', evidence: `preferences=${prefs.length}`, rootCause: '偏好层未初始化或全部 retired', autoFixable: true, fixer: 'bootstrap-preferences' })
  if (!bt) out.push({ id: 'backtest-missing', kind: 'learning', severity: 'medium', title: '离线回测报告缺失', evidence: 'backtest-report.json 不存在', rootCause: '回测未运行', autoFixable: true, fixer: 'rerun-backtest' })
  else if (bt.ok === false) out.push({ id: 'backtest-failed', kind: 'learning', severity: 'high', title: '离线回测未通过', evidence: `falsePositiveRate=${bt.falsePositiveRate} r2OnQuestion=${bt.r2OnQuestion}`, rootCause: '策略规则误触发（回归），不能自动改判据，需人工检查', autoFixable: false })

  // 探针异常：安装副本漂移可自动同步；配置/记忆/宿主状态只给确认项。
  const pl = probes?.plugins ?? {}
  // 只有源与安装根都存在时才判漂移；CI 里未安装依赖时源/根可能不同步存在，不能误报。
  if (pl.src && pl.installed && ((pl.missingInstalled?.length ?? 0) + (pl.mismatched?.length ?? 0) > 0)) out.push({ id: 'install-drift', kind: 'runtime', severity: 'high', title: `安装副本与源码不一致（缺 ${pl.missingInstalled?.length ?? 0} / 不同 ${pl.mismatched?.length ?? 0}）`, evidence: `missing=${(pl.missingInstalled ?? []).join(',')} mismatched=${(pl.mismatched ?? []).join(',')}`, rootCause: '同步安装副本未完成，或宿主加载的是旧副本', autoFixable: true, fixer: 'sync-install-copy' })
  // BOM 会让 JSON 解析直接失败、插件加载不起来（2027-01-02 memory-hub 就是这样挂的）。
  // 去 BOM 是无损动作，所以进自动修复白名单；但命中文件里可能有别人的包，evidence 要列全。
  try {
    const bom = bomRoots().flatMap((r) => scanBom(r).slice(0, 50))
    if (bom.length) out.push({
      id: 'bom-in-files', kind: 'runtime', severity: 'high',
      title: `${bom.length} 个文件带 UTF-8 BOM（JSON 会解析失败、插件加载不起来）`,
      evidence: bom.slice(0, 6).join(','),
      rootCause: '写入方用了带 BOM 的 UTF-8（PowerShell 5.1 的 Set-Content -Encoding UTF8 默认加 BOM）',
      autoFixable: true, fixer: 'de-bom',
    })
  } catch {}
  // CI 红（GitHub Actions）也该被自己发现：ci-watch 写 ci-status.json，巡检据此报候选。
  // CI 属「交付/维护」邻近层，不是运行时使用场景；只记录与告警，不混入运行时自迭代候选。
  if (probes?.runtime?.ciFailing) out.push({ id: 'ci-failing', kind: 'delivery', severity: 'high', title: '远端 CI 最近一次检查未通过', evidence: 'ci-status.json', rootCause: '代码/测试在 GitHub Actions 环境失败（与本地环境差异或真实回归）', autoFixable: false, needsConfirm: '读 Actions annotation 定位失败用例并修（本地 npm test 与 CI 环境差异）' })
  // 配置声明了插件、包里却没装：宿主启动时会把加载不了的条目剪掉并回写配置（2026-12-30 重启后「插件全挂+配置丢失」的根因）。
  try {
    const pi = inspectProfile()
    if (pi.patch && pi.missing.length) out.push({ id: 'profile-packages-missing', kind: 'config', severity: 'high', title: `cordis.patch.yml 声明了 ${pi.missing.length} 个插件，但 profile 的 node_modules 里没装`, evidence: pi.missing.map((m) => `${m.id}:${m.name}`).join(',').slice(0, 300), rootCause: 'profile 包缺失：启动时 import 失败，宿主会剪掉这些配置条目并回写（配置随之丢失）', autoFixable: false, needsConfirm: '从备份家目录补 node_modules，或在该 profile 目录执行 pnpm install' })
  } catch {}
  
    // 资源基线：从实际会话命令里学到的路径，现在消失了。
  // 这是「没预设过的问题」也能被发现的入口：不猜具体文件，记录用过的路径再复查。
  try {
    const vanished = detectVanished({ minCount: 2 })
    for (const x of vanished.slice(0, 3)) {
      out.push({
        id: 'resource-vanished:' + x.path,
        kind: 'runtime',
        severity: 'medium',
        title: '用过的资源消失：' + x.path + '（记录 ' + x.count + ' 次）',
        evidence: JSON.stringify(x),
        rootCause: '资源基线里记录过该路径（来自实际会话命令），现在不存在',
        autoFixable: false,
      })
    }
  } catch {}

// 数据根整体丢失：记忆=0 + 配置缺失 + 会话空（+ storages 缺）同时出现时收敛成一条根因候选。
  // 2026-12-30 的教训：只报 config-missing，把「家目录被清空」误诊成「配置没写」，且没有可执行的修复。
  const dr = detectDataRoot({ probes })
  if (dr.present || dr.partial) {
    out.push({
      id: 'data-root-lost', kind: 'data-health', severity: dr.present ? 'high' : 'medium',
      title: dr.present
        ? `数据根整体丢失：记忆 md=${dr.home.memoryMd} / 配置=${dr.home.profilePatch ? '在' : '缺'} / 会话=${dr.home.sessions}（镜像 ${dr.mirrorPath ?? '无'}）`
        : `数据根疑似受损（${dr.hits}/4 症状，证据不足先观察）`,
      evidence: JSON.stringify({ home: dr.home, mirror: dr.mirror, symptoms: dr.symptoms }),
      rootCause: dr.rootCause,
      autoFixable: dr.fixable,
      fixer: dr.fixable ? 'restore-home-from-mirror' : undefined,
      needsConfirm: dr.fixable
        ? '恢复只补缺失文件、不覆盖新写入；附件默认不搬（需人工确认）'
        : '设置 DSH_SELF_ITERATION_MIRROR_HOME 或 DATA_DIR/home-mirror.json 指向可用备份家目录',
    })
  }
  if (probes?.config && probes.config.profilePatch === false && !dr.present) {
    // 归因提示：配置缺失同时记忆为 0，多半不是「没写配置」，而是家目录被替换/清空（2026-12-30 误诊点）。
    const memZero = probes?.memory?.memoryFiles === 0
    out.push({
      id: 'config-missing', kind: 'config', severity: 'high', title: 'profile 配置文件缺失',
      evidence: memZero ? 'cordis.patch.yml 不存在，且 memory 下 md 数为 0' : 'cordis.patch.yml 不存在',
      rootCause: memZero ? '疑似家目录被替换/清空（配置与记忆同时缺失），而非单点配置丢失' : 'DSH profile 配置缺失',
      autoFixable: false,
      needsConfirm: memZero ? '核对 ~/.dsh 是否仍指向原家目录（junction/镜像），再走保险库或镜像恢复' : '检查 DSH profile 配置',
    })
  }
  if (probes?.memory && probes.memory.memoryDirExists === false && !dr.present) out.push({ id: 'memory-missing', kind: 'memory', severity: 'medium', title: '记忆目录缺失', evidence: 'memory 目录不存在', rootCause: 'DSH 记忆目录未初始化', autoFixable: false, needsConfirm: '检查记忆中枢/DSH_HOME' })
  if (probes?.runtime && probes.runtime.closeoutFresh === false && probes.runtime.closeoutAt) out.push({ id: 'closeout-stale', kind: 'runtime', severity: 'low', title: `收尾记录超过15分钟未更新（${probes.runtime.closeoutAt}）`, evidence: 'closeout.jsonl 最新记录', rootCause: '宿主可能未运行/未触发收尾', autoFixable: false, needsConfirm: '检查宿主是否在运行' })

  // v4.3 范围扩展（2026-12-31 用户明确）：DSH 其他功能（记忆中枢等）的告警必须进候选，
  // 不能因为「归属其他功能」只当 advisory 旁注——无损项由 agent 按队列自动修；
  // 合并/删除/软静音/记忆中枢产品门限调整由助手全权（快照+留痕+可回滚），不再等用户确认（见目标定义三·一）。
  try {
    const tail = String((opts.closeout ?? readCloseout())?.tail ?? '')
    const hubLines = tail.split('；')
      .filter((l) => l.includes('memory-hub') && /零余量|>|lint|baselineSelfCheck/.test(l))
      .slice(0, 3)
    for (const l of hubLines) {
      const key = l.replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 36)
      out.push({
        id: 'hub:' + key,
        kind: 'hub',
        severity: 'medium',
        title: l.slice(0, 200),
        evidence: 'closeout.jsonl 最新记录 tail',
        rootCause: '记忆中枢容量/质量门超限（零余量），属 DSH 其他功能',
        autoFixable: false,
        // 2026-12-31 口径：其他功能属系统内、助手全权负责；安全阀是快照/留痕/回归检查，不是等用户确认。
        needsConfirm: '可由 agent 全权执行：无损项直接修；合并/软静音/产品门限调整先快照、附依据、留痕可回滚；自评判据门限只提案不自动改',
      })
    }
  } catch {}

  // signals-state.json 里的非会话键（历史 unknown 残留）
  try {
    const sp = join(DATA_DIR, 'signals-state.json')
    if (existsSync(sp)) {
      const st = JSON.parse(readFileSync(sp, 'utf8'))
      const badKeys = Object.keys(st).filter((k) => !/^session-/.test(k))
      if (badKeys.length) out.push({ id: 'signals-state-dirty', kind: 'data-health', severity: 'low', title: `signals-state.json 有 ${badKeys.length} 个非会话键`, evidence: badKeys.join(','), rootCause: '历史 unknown 状态或旧格式残留', autoFixable: true, fixer: 'clean-state' })
    }
  } catch {}

  const recent = valid.slice(-20)
  const repeats = recent.filter((s) => s.repeatRequest).length
  if (repeats >= 2) out.push({ id: 'repeat-requests', kind: 'behavior', severity: 'low', title: `近 ${recent.length} 轮有 ${repeats} 次重复要求`, evidence: `repeatRequest=${repeats}`, rootCause: '用户重复同一要求，可能上轮未做到位', autoFixable: false })
  const failures = recent.reduce((a, s) => a + (s.toolFailures ?? 0), 0)
  const calls = recent.reduce((a, s) => a + (s.tools?.length ?? 0), 0)
  if (calls >= 5 && failures / calls > 0.1) out.push({ id: 'tool-failures', kind: 'behavior', severity: 'medium', title: `近20轮工具失败率 ${(failures / calls * 100).toFixed(1)}%（${failures}/${calls}）`, evidence: 'tool/result data.error', rootCause: '工具调用失败偏多，检查参数或环境', autoFixable: false })
  const openCorr = (opts.corrections ?? readCorrections()).filter((c) => c.status !== 'closed' && !isMisjudgedCorrection(c)).length
  if (openCorr > 0) out.push({ id: 'open-corrections', kind: 'behavior', severity: 'medium', title: `有 ${openCorr} 条用户纠正未闭环`, evidence: 'corrections.jsonl', rootCause: '纠正尚未落到机制层', autoFixable: false })
  const unknownKind = valid.filter((s) => (s.instructionKind ?? 'unknown') === 'unknown').length
  if (valid.length >= 5 && unknownKind / valid.length > 0.5) out.push({ id: 'baseline-drift', kind: 'behavior', severity: 'low', title: `指令类型 unknown 占 ${Math.round(unknownKind / valid.length * 100)}%（旧信号缺字段或分类未覆盖）`, evidence: `unknown=${unknownKind}/${valid.length}`, rootCause: '旧 schema 信号或新指令类型未覆盖', autoFixable: false })

  const co = opts.closeout ?? readCloseout()
  const markerFp = probes?.runtime?.markerFingerprint ?? null
  const diskFp = probes?.runtime?.hostDiskFingerprint ?? probes?.runtime?.diskFingerprint ?? hostCoreFingerprint()
  if (markerFp && markerFp !== diskFp) {
    out.push({ id: 'host-fingerprint', kind: 'runtime', severity: 'high', title: `宿主内存代码落后磁盘（${markerFp} ≠ ${diskFp}）`, evidence: 'apply-marker.json', rootCause: '插件代码已更新但未热重载', autoFixable: false, needsConfirm: '热重载：plugin_manager set_plugin include:self-iteration enabled=false→true' })
  } else if (co && co.coreFingerprint && co.coreFingerprint !== hostCoreFingerprint()) {
    out.push({ id: 'host-fingerprint', kind: 'runtime', severity: 'low', title: `收尾记录指纹与磁盘不一致（${co.coreFingerprint} ≠ ${hostCoreFingerprint()}）`, evidence: 'closeout.jsonl 最新记录', rootCause: 'closeout 写入后宿主模块又有变化（下次收尾会更新）', autoFixable: false, needsConfirm: '观察一轮或热重载' })
  }
  // v4.2 P2：宿主退出/重启打断的爆发——单次 interrupted 正常，短时间内反复出现说明宿主不稳，
  // 需要 agent 结合 closeout-error.log 与宿主日志查根因（不是把每次打断都当故障）。
  try {
    // 只统计「最近一次修好之后」产生的收尾记录：历史 interrupted 不反复记账，
    // 修好后又有新打断才能真正复发并再次入队。
    let baselineAt = 0
    try {
      const done = readFileSync(join(DATA_DIR, 'tasks.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
        .filter((r) => r.id === 'closeout-interrupted' && r.status === 'done' && r.at)
      baselineAt = done.length ? Math.max(...done.map((r) => r.at)) : 0
    } catch {}
    const recentCo = readFileSync(join(DATA_DIR, 'closeout.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      .filter((r) => (r.at ?? 0) > baselineAt)
      .slice(-5)
    const interrupted = recentCo.filter((r) => r.outcome === 'interrupted').length
    if (recentCo.length >= 2 && interrupted >= 2) out.push({ id: 'closeout-interrupted', kind: 'runtime', severity: 'medium', title: `最近 ${recentCo.length} 次收尾有 ${interrupted} 次被打断`, evidence: 'closeout.jsonl + closeout-error.log', rootCause: '宿主频繁退出/重启或收尾子进程被杀', autoFixable: false, needsConfirm: '查重启窗口与 closeout-error.log，确认是退出打断还是收尾崩溃' })
  } catch {}
  // 不变量 + 生成式枚举（失败项）与失败聚类：发现固定规则覆盖不到的异常。
  const inv = opts.invariants ?? (() => { try { return checkInvariants({ profile }) } catch { return null } })()
  for (const f of inv?.failures ?? []) {
    out.push({ id: 'invariant:' + (f.rule ?? 'unknown') + ':' + String(f.input ?? f.detail ?? '').slice(0, 24), kind: 'invariant', severity: 'high', title: '不变量失败：' + (f.rule ?? '') + (f.input ? `（${f.input}）` : ''), evidence: JSON.stringify(f), rootCause: '生成式枚举/数据不变量不满足（策略规则回归或数据脏）', autoFixable: false, needsConfirm: '检查策略规则/数据' })
  }
  return out
}

/** 只有「规范源码仓库」才允许把源码同步进安装副本。
 * 规范仓库 = WORKSPACE/projects/dsh-self-iteration（或 DSH_SELF_ITERATION_SOURCE_REPO 显式指定）。
 * 2026-12-31 实测：在临时导出的 HEAD 副本里跑测试，自愈把临时副本当源码，sync-install-copy 把真实安装副本覆盖成旧版。
 * 从安装副本自身运行时 REPO_ROOT 就是安装根（源=安装，拷贝是空操作），同样不需要执行。
 * CI 等没有工作区布局（WORKSPACE/projects/dsh-self-iteration 不存在）的环境：只认「带 .git 且包名是 dsh-self-iteration」的
 * 仓库工作树——git archive 导出的临时副本没有 .git，照样被拒绝。 */
export function canSyncInstallCopy(srcRoot = REPO_ROOT) {
  const same = (a, b) => {
    try { return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase() }
    catch { return resolve(a).toLowerCase() === resolve(b).toLowerCase() }
  }
  if (process.env.DSH_SELF_ITERATION_SOURCE_REPO) return same(srcRoot, process.env.DSH_SELF_ITERATION_SOURCE_REPO)
  const workspaceRepo = join(WORKSPACE, 'projects', 'dsh-self-iteration')
  if (existsSync(join(workspaceRepo, 'package.json'))) return same(srcRoot, workspaceRepo)
  try {
    return existsSync(join(srcRoot, '.git')) && JSON.parse(readFileSync(join(srcRoot, 'package.json'), 'utf8')).name === 'dsh-self-iteration'
  } catch { return false }
}

export const FIXERS = {
  'quarantine-signals': {
    files: ['signals.jsonl'],
    apply() {
      const rows = readSignals(2000)
      const valid = rows.filter(isValidSignal)
      const bad = rows.filter((s) => !isValidSignal(s))
      if (bad.length) appendFileSync(QUARANTINE, bad.map((b) => JSON.stringify(b)).join('\n') + '\n', 'utf8')
      writeFileSync(join(DATA_DIR, 'signals.jsonl'), valid.map((v) => JSON.stringify(v)).join('\n') + (valid.length ? '\n' : ''), 'utf8')
    },
    verify() { return readSignals(2000).every(isValidSignal) },
  },
  'rebuild-profile': {
    files: ['profile.json'],
    apply() { buildProfile() },
    verify() { const p = readProfile(); return !!(p && p.turns > 0) },
  },
  'refresh-effects': {
    files: ['effects-report.json', 'rule-status.json'],
    apply() { evaluateEffects() },
    verify() { return !!readEffectReport() },
  },
  'bootstrap-preferences': {
    files: ['preferences.jsonl'],
    apply() { bootstrapPreferences() },
    verify() { return readPreferences().some((p) => p.status === 'active') },
  },
  'rerun-backtest': {
    files: ['backtest-report.json'],
    apply() { runBacktest() },
    verify() { const b = readBacktestReport(); return !!(b && b.ok) },
  },
  'clean-state': {
    files: ['signals-state.json'],
    apply() {
      const p = join(DATA_DIR, 'signals-state.json')
      if (!existsSync(p)) return
      const st = JSON.parse(readFileSync(p, 'utf8'))
      for (const k of Object.keys(st)) if (!/^session-/.test(k)) delete st[k]
      writeFileSync(p, JSON.stringify(st, null, 2), 'utf8')
    },
    verify() {
      const p = join(DATA_DIR, 'signals-state.json')
      if (!existsSync(p)) return true
      return Object.keys(JSON.parse(readFileSync(p, 'utf8'))).every((k) => /^session-/.test(k))
    },
  },
  'sync-install-copy': {
    files: [],
    apply() {
      const home = process.env.DSH_HOME || join(homedir(), '.dsh')
      const srcRoot = REPO_ROOT
      const instRoot = process.env.DSH_SELF_ITERATION_INSTALL_ROOT || join(home, 'profiles', 'desktop', 'node_modules', 'dsh-self-iteration')
      // 非规范源码仓库（临时导出副本等）一律不同步：否则会把真实安装副本覆盖成那份代码。
      if (!canSyncInstallCopy(srcRoot)) return
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      for (const f of collectProbes().plugins.required) {
        const src = join(srcRoot, f)
        if (!existsSync(src)) continue
        const dst = join(instRoot, f)
        if (existsSync(dst)) { mkdirSync(join(BACKUPS, stamp, 'inst'), { recursive: true }); copyFileSync(dst, join(BACKUPS, stamp, 'inst', f.replace(/[\\/]/g, '_'))) }
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
      }
    },
    verify() { const p = collectProbes(); return (p.plugins.missingInstalled?.length ?? 0) === 0 && (p.plugins.mismatched?.length ?? 0) === 0 },
  },
  'ensure-dirs': {
    files: [],
    apply() { mkdirSync(BACKUPS, { recursive: true }) },
    verify() { return existsSync(BACKUPS) },
  },
  // 去 BOM：只删文件头三个字节，内容不变；先按时间戳备份，verify 复核全量扫描为 0。
  'de-bom': {
    files: [],
    apply() {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      for (const f of bomRoots().flatMap((r) => scanBom(r))) {
        try {
          const buf = readFileSync(f)
          if (!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) continue
          const dst = join(BACKUPS, stamp, 'bom')
          mkdirSync(dst, { recursive: true })
          // 备份名必须替换 `:`：否则 Windows 会把 "F:_dsh-home_..." 当成文件 F 的 ADS。
          copyFileSync(f, join(dst, f.replace(/[:\\/]/g, '_')))
          writeFileSync(f, buf.subarray(3).toString('utf8'), 'utf8')
        } catch {}
      }
    },
    verify() { return bomRoots().flatMap((r) => scanBom(r)).length === 0 },
  },
  // 数据根整体丢失后的恢复：只补齐镜像里存在、目标里缺失的文件（不覆盖新写入），再按三症状复验。
  'restore-home-from-mirror': {
    files: [],
    apply() { restoreFromMirror() },
    verify() { return verifyRestored().ok },
  },
  'prune-quarantine': {
    files: ['signals.quarantine.jsonl'],
    apply() { rotateOne(QUARANTINE, 500) },
    verify() { return lineCount(QUARANTINE) <= 500 },
  },
}

/** 单候选修复执行（巡检自动衔接用）：备份 → 应用 → 验证 → 失败回滚，写 actions/reflections。 */
/** 备份只保留最近 20 份（口径 2026-12-31，防磁盘膨胀）。 */
export function pruneBackups(max = 20) {
  try {
    const names = readdirSync(BACKUPS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    while (names.length > max) { const n = names.shift(); rmSync(join(BACKUPS, n), { recursive: true, force: true }) }
  } catch {}
}

export function repairOne(cand, opts = {}) {
  const at = nowIso()
  const stamp = at.replace(/[:.]/g, '-')
  const base = { at, id: cand.id, kind: cand.kind, severity: cand.severity, title: cand.title, evidence: cand.evidence, rootCause: cand.rootCause }
  const fixer = cand.autoFixable ? (opts.fixers?.[cand.fixer] ?? FIXERS[cand.fixer]) : null
  if (!fixer) {
    const rec = { ...base, action: 'none', status: cand.needsConfirm ? 'needs-confirm' : 'observe', needsConfirm: cand.needsConfirm ?? null }
    try { appendFileSync(ACTIONS, JSON.stringify(rec) + '\n', 'utf8') } catch {}
    return rec
  }
  const backup = []
  for (const f of fixer.files ?? []) {
    const p = join(DATA_DIR, f)
    const existed = existsSync(p)
    let dst = null
    if (existed) { mkdirSync(join(BACKUPS, stamp), { recursive: true }); dst = join(BACKUPS, stamp, f); copyFileSync(p, dst) }
    backup.push({ file: f, existed, dst })
  }
  let verified = false
  let error = null
  try { fixer.apply() } catch (e) { error = String((e && e.message) || e).slice(0, 200) }
  if (!error) { try { verified = !!fixer.verify() } catch (e) { error = String((e && e.message) || e).slice(0, 200) } }
  let rolledBack = false
  if (!verified) {
    for (const b of [...backup].reverse()) {
      const p = join(DATA_DIR, b.file)
      try { if (b.existed && b.dst) copyFileSync(b.dst, p); else rmSync(p, { force: true }) } catch {}
    }
    rolledBack = true
    try { appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic: cand.id, cause: error ?? 'verify-failed', lesson: `修复动作 ${cand.fixer} 未通过验证，已回滚`, nextTime: '检查修复前置条件与验证用例，不自动重试' }) + '\n', 'utf8') } catch {}
  }
  const rec = { ...base, action: cand.fixer, status: verified ? 'fixed' : 'failed-rolled-back', verified, rolledBack, error, backup: backup.map((b) => b.file) }
  try { appendFileSync(ACTIONS, JSON.stringify(rec) + '\n', 'utf8') } catch {}
  try { pruneBackups() } catch {}
  return rec
}

function lineCount(f) { try { return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).length } catch { return 0 } }
function rotateOne(file, keep) {
  try {
    if (!existsSync(file)) return 0
    const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    if (lines.length <= keep) return 0
    const cut = lines.length - keep
    const archiveDir = join(BACKUPS, 'archive-' + new Date().toISOString().slice(0, 10))
    mkdirSync(archiveDir, { recursive: true })
    appendFileSync(join(archiveDir, file.split(/[\\/]/).pop() + '.old'), lines.slice(0, cut).join('\n') + '\n', 'utf8')
    writeFileSync(file, lines.slice(cut).join('\n') + '\n', 'utf8')
    return cut
  } catch { return 0 }
}
/** 轮转：各日志保留窗口，旧行归档到 backups/archive-<date>/，防止无限增长。 */
export function rotateLogs() {
  const out = {}
  for (const [f, keep] of [['signals.jsonl', 2000], ['actions.jsonl', 500], ['archive.jsonl', 200], ['strategy-effects.jsonl', 1000], ['closeout.jsonl', 500], ['closeout-error.log', 200], ['signals.quarantine.jsonl', 500], ['reflections.jsonl', 500], ['rule-candidates.jsonl', 500]]) {
    out[f] = rotateOne(join(DATA_DIR, f), keep)
  }
  return out
}

/** 学习沉淀：从反思/成功修复生成规则或 playbook 候选（只提案，不直接改策略）。 */
export function buildRuleCandidates() {
  const at = nowIso()
  const cands = []
  // 可执行的行为规则候选（带 text/when）：经 approveCandidates() 批准后由 strategy 按上下文触发。
  cands.push({ at, id: 'rule-repeat', kind: 'rule', text: '用户重复要求，先复核上轮是否做到位再答', when: 'repeat', status: 'proposed', requires: '隐藏套件/回测通过后 approved' })
  cands.push({ at, id: 'rule-tool-fail', kind: 'rule', text: '工具失败偏多，先核对参数与环境再重试', when: 'tool-fail', status: 'proposed', requires: '隐藏套件/回测通过后 approved' })
  cands.push({ at, id: 'rule-open-corr', kind: 'rule', text: '有未闭环纠正，先回应并确认闭环', when: 'open-corr', status: 'proposed', requires: '隐藏套件/回测通过后 approved' })
  for (const r of readReflections().slice(-20)) cands.push({ at, id: 'reflect-' + r.topic, kind: 'rule-candidate', title: `从反思沉淀：${r.lesson}`, evidence: r.cause, status: 'proposed', requires: '回测+锚集通过后上线' })
  for (const a of readActions().filter((x) => x.status === 'fixed').slice(-10)) cands.push({ at, id: 'fix-' + a.id, kind: 'playbook-candidate', title: `把 ${a.action} 纳入 ${a.id} 的自动修复`, evidence: a.evidence, status: 'proposed', requires: '基准对比无回归' })
  const seen = new Set()
  if (existsSync(CANDIDATES)) for (const l of readFileSync(CANDIDATES, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { seen.add(JSON.parse(l).id) } catch {} }
  const fresh = cands.filter((c) => !seen.has(c.id))
  if (fresh.length) { try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(CANDIDATES, fresh.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8') } catch {} }
  return { file: CANDIDATES, added: fresh.length, total: seen.size + fresh.length }
}

/** 候选规则批准：只有基准 ok 且不变量通过时才把 proposed 的 rule 候选标为 approved。 */
export function approveCandidates(opts = {}) {
  try {
    if (!existsSync(CANDIDATES)) return { approved: 0 }
    const bt = opts.backtest ?? readBacktestReport()
    const inv = opts.invariants ?? checkInvariants()
    if (!(bt && bt.ok) || !(inv && inv.ok)) {
      recordAdjudication({ kind: 'rule', subject: 'rule-batch', verdict: 'reject', reason: 'gate-failed', gates: [
        { id: 'R2', pass: !!(bt && bt.ok), note: '自身回测' }, { id: 'R3', pass: !!(inv && inv.ok), note: '不变量' },
      ] })
      return { approved: 0, reason: 'gate-failed' }
    }
    const rows = readFileSync(CANDIDATES, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    let approved = 0
    for (const r of rows) if (r.kind === 'rule' && r.status === 'proposed' && r.text) {
      r.status = 'approved'; r.approvedAt = nowIso(); approved += 1
      recordAdjudication({ kind: 'rule', subject: r.id ?? 'rule', verdict: 'approve', reason: 'backtest+invariants-passed', gates: [
        { id: 'R1', pass: !!(r.text && r.when), note: '有 text/when' }, { id: 'R2', pass: true, note: '自身回测 ok' }, { id: 'R3', pass: true, note: '不变量 ok' },
      ] })
    }
    if (approved > 0) writeFileSync(CANDIDATES, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    return { approved }
  } catch { return { approved: 0 } }
}

/** 运行报告（人可读）：把信号/画像/偏好/效果/自愈/基准/探针汇总成一份 markdown。 */
export function writeReport(opts = {}) {
  const p = readProfile()
  const eff = readEffectReport()
  const bench = opts.bench ?? scoreBenchmark()
  const ar = readArchive()
  const acts = readActions()
  const refl = readReflections()
  const pr = opts.probes ?? readProbes()
  const adopted = ar.filter((r) => r.status === 'adopted').sort((a, b) => b.version - a.version)[0]
  const candCount = existsSync(CANDIDATES) ? readFileSync(CANDIDATES, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0
  const lines = [
    '# 自迭代运行报告', '',
    `- 生成时间：${nowIso()}`,
    `- 有效信号：${p?.turns ?? 0} 轮；画像：${p?.turns ?? 0} 轮（dominantTask=${p?.dominantTask ?? 'n/a'}）`,
    `- 偏好条目：${readPreferences().filter((x) => x.status === 'active').length} 条 active`,
    `- 规则停用：${eff?.disabled?.length ?? 0} 条；效果报告时间：${eff?.at ?? '无'}`,
    `- 基准分：${bench.value}；adopted 版本：${adopted ? 'v' + adopted.version : '无'}`,
    `- 自愈动作：${acts.filter((a) => a.status === 'fixed').length} 次修复 / ${acts.filter((a) => a.status === 'failed-rolled-back').length} 次失败回滚 / ${acts.filter((a) => a.status === 'needs-confirm').length} 次待确认`,
    `- 反思：${refl.length} 条；规则候选：${candCount} 条`,
    `- 探针：指纹匹配=${pr?.runtime?.fingerprintMatch}；插件缺失=${pr?.plugins?.missingInstalled?.length ?? 0}；open 纠正=${pr?.behavior?.openCorrections ?? 0}；记忆文件=${pr?.memory?.memoryFiles ?? 0}；笔记文件=${pr?.memory?.noteFiles ?? 0}`,
    '',
    '## 未完成边界',
    '- 在线效果需≥20轮真实信号；followUpCalibrated=false（R6 暂不启用）；外部事实仅按需；代码自修改未做（沙箱内补丁留待后续）。',
  ]
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, 'self-iteration-report.md'), lines.join('\n') + '\n', 'utf8') } catch {}
  return lines.join('\n')
}

/** 修复：备份 → 应用 → 验证 → 失败回滚；写 actions 与 reflections；然后学习沉淀与报告。 */
export function runSelfHealing(opts = {}) {
  const at = nowIso()
  const stamp = at.replace(/[:.]/g, '-')
  let probes = null
  try { probes = collectProbes() } catch {}
  const candidates = opts.candidates ?? discover({ ...opts, probes })
  const actions = []
  let fixed = 0, failed = 0, skipped = 0
  for (const c of candidates) {
    const base = { at: nowIso(), id: c.id, kind: c.kind, severity: c.severity, title: c.title, evidence: c.evidence, rootCause: c.rootCause }
    const fixer = c.autoFixable ? (opts.fixers?.[c.fixer] ?? FIXERS[c.fixer]) : null
    if (!fixer) {
      skipped += 1
      actions.push({ ...base, action: 'none', status: c.needsConfirm ? 'needs-confirm' : 'observe', needsConfirm: c.needsConfirm ?? null })
      continue
    }
    const backup = []
    for (const f of fixer.files ?? []) {
      const p = join(DATA_DIR, f); const existed = existsSync(p)
      let dst = null
      if (existed) { mkdirSync(join(BACKUPS, stamp), { recursive: true }); dst = join(BACKUPS, stamp, f); copyFileSync(p, dst) }
      backup.push({ file: f, existed, dst })
    }
    let verified = false
    let error = null
    try { fixer.apply() } catch (e) { error = String(e?.message ?? e).slice(0, 200) }
    if (!error) { try { verified = !!fixer.verify() } catch (e) { error = String(e?.message ?? e).slice(0, 200) } }
    let rolledBack = false
    if (!verified) {
      for (const b of [...backup].reverse()) {
        const p = join(DATA_DIR, b.file)
        try { if (b.existed && b.dst) copyFileSync(b.dst, p); else rmSync(p, { force: true }) } catch {}
      }
      rolledBack = true
      failed += 1
      try { appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic: c.id, cause: error ?? 'verify-failed', lesson: `修复动作 ${c.fixer} 未通过验证，已回滚`, nextTime: '检查修复前置条件与验证用例，不自动重试' }) + '\n', 'utf8') } catch {}
    } else fixed += 1
    actions.push({ ...base, action: c.fixer, status: verified ? 'fixed' : 'failed-rolled-back', verified, rolledBack, error, backup: backup.map((b) => b.file) })
  }
  for (const a of actions) { try { appendFileSync(ACTIONS, JSON.stringify(a) + '\n', 'utf8') } catch {} }
  try {
    const eff = opts.effects ?? readEffectReport()
    const existing = new Set(readReflections().map((r) => r.topic))
    for (const id of eff?.disabled ?? []) {
      const topic = 'rule-disabled:' + id
      if (!existing.has(topic)) appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic, cause: '效果评估未优于基线', lesson: `规则 ${id} 已自动停用`, nextTime: '检查该规则触发条件，恢复前重跑回测' }) + '\n', 'utf8')
    }
  } catch {}
  let learning = null, report = null, bench = null, archived = null, adopt = null
  try { learning = buildRuleCandidates() } catch {}
  let approval = null
  try { approval = approveCandidates() } catch {}
  try { rotateLogs() } catch {}
  try {
    bench = scoreBenchmark()
    if (fixed > 0 || !readArchive().length) {
      archived = archiveVersion({ label: `self-heal ${at}`, change: actions.filter((a) => a.status === 'fixed').map((a) => a.id).join(',') || 'baseline', score: bench })
      adopt = adoptBest()
    }
  } catch {}
  try { report = writeReport({ bench, probes }) } catch {}
  return { at, candidates: candidates.length, fixed, failed, skipped, actions, learning, approval, bench, archived, adopt, report }
}

if (process.argv[1]?.endsWith('self-heal.mjs')) {
  console.log(JSON.stringify(runSelfHealing(), null, 2))
}
