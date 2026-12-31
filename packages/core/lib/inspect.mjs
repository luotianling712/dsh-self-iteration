#!/usr/bin/env node
// 后台巡检 CLI（v4.1 C/E）：探针 → 发现 → 诊断落盘 → 自动衔接修复(白名单+停机线+观察窗口) → 假设请求/积压升级。
// 宿主用 setInterval 以子进程调用（不阻塞事件循环），也可手动跑。只对白名单可逆动作动手，其余只记录。
// 运行时域：内存版本落后磁盘时写热重载请求（不重启，靠 plugin_manager 关开加载）。
import { collectProbes } from './probes.mjs'
import { discover, repairOne, readActions } from './self-heal.mjs'
import { diagnoseAll } from './diagnose.mjs'
import { buildBrief, openRequests, requestHypothesis, readHypotheses, attachExperiment, closeRequest } from './hypothesize.mjs'
import { planCauses, recordCauses } from './cause-log.mjs'
import { pickTexts, differenceExperiment } from './experiment.mjs'
import { detectAnomalies, detectTaskAnomalies } from './anomaly.mjs'
import { startObservation, isBlacklisted } from './observe.mjs'
import { traceStats, readTraces } from './trace.mjs'
import { readCorrections } from './profile.mjs'
import { readSignals } from './signals.mjs'
import { enqueueCandidates, enqueueReload, pruneTasks } from './tasks.mjs'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

/** 单实例巡检锁：多会话/多宿主同时跑时只允许一个写 DATA_DIR（口径 2026-12-31）。 */
function acquireLock({ staleMs = 2 * 3600000 } = {}) {
  const p = join(DATA_DIR, 'inspect.lock')
  const take = () => {
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      const fd = openSync(p, 'wx')
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      closeSync(fd)
      return () => { try { rmSync(p, { force: true }) } catch {} }
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        try {
          const st = statSync(p)
          if (Date.now() - st.mtimeMs > staleMs) { rmSync(p, { force: true }); return take() }
        } catch {}
      }
      return null
    }
  }
  return take()
}

const STOPLINE = 3

function recentFixedCount(id) {
  try { return readActions().filter((a) => a.id === id && a.status === 'fixed').length } catch { return 0 }
}

export function inspect(opts = {}) {
  const at = new Date().toISOString()
  const release = acquireLock()
  if (!release) {
    return { at, skipped: 'locked', candidates: 0, diagnosed: 0, needsMoreEvidence: 0, repaired: [], reloadRequested: false, reload: null, experiments: [], anomalies: [], openRequests: 0, requestId: null }
  }
  try { return inspectCore(opts) } finally { release() }
}

function inspectCore({ request = true, autoRepair = true } = {}) {
  const at = new Date().toISOString()
  const probes = collectProbes()
  const candidates = discover({ probes })
  // 未预设类别：轨迹分布偏离历史基线也作为候选（不在手写清单里），交给诊断/假设解读。
  const anomalies = detectAnomalies({ rows: readTraces(500) })
  if (anomalies.ok) {
    for (const d of anomalies.deviations) {
      candidates.push({
        id: 'anomaly:' + d.metric,
        kind: 'behavior',
        severity: 'medium',
        title: `轨迹偏离基线：${d.metric} 中位 ${d.recent} vs ${d.baseline}（z=${d.z}，${d.direction}）`,
        evidence: JSON.stringify(d),
        rootCause: '未知偏离（未预设类别），需假设生成解读',
        autoFixable: false,
        needsConfirm: '记录并观察；由假设生成给出解释与检查',
      })
    }
  }
  // v4.2 P2：按任务类型的场景基线偏离（同样属于未预设类别）。
  const taskAnomalies = detectTaskAnomalies({ rows: readSignals(800) })
  if (taskAnomalies.ok) {
    for (const d of taskAnomalies.deviations) {
      candidates.push({
        id: 'anomaly-task:' + d.task + ':' + d.metric,
        kind: 'behavior',
        severity: 'medium',
        title: `任务「${d.task}」${d.metric} 偏离自身基线：${d.recent} vs ${d.baseline}（z=${d.z}）`,
        evidence: JSON.stringify(d),
        rootCause: '该任务类型的耗时/失败/步数分布异常，需按场景解读',
        autoFixable: false,
        needsConfirm: '按任务类型排障：查该场景的工具序列与失败点，再决定修探针或修流程',
      })
    }
  }
  const diag = diagnoseAll()
  const traces = traceStats(50)

  const repaired = []
  if (autoRepair) {
    const auto = candidates.filter((c) => c.autoFixable && c.fixer && !isBlacklisted(c.id) && recentFixedCount(c.id) < STOPLINE)
    for (const c of auto.slice(0, 3)) {
      try {
        const r = repairOne(c)
        if (r.status === 'fixed') {
          startObservation({ candidateId: c.id, fixer: c.fixer })
          repaired.push(c.id)
        }
      } catch {}
    }
  }

  const markerFp = probes.runtime?.markerFingerprint ?? null
  // 判「宿主是否需要重载」只看宿主模块图；全量 diskFingerprint 含子进程模块，会误报。
  const diskFp = probes.runtime?.hostDiskFingerprint ?? probes.runtime?.diskFingerprint ?? null
  let reloadRequested = false
  let reload = null
  if (markerFp && diskFp && markerFp !== diskFp) {
    reload = { at, from: markerFp, to: diskFp, action: 'plugin_manager set_plugin include:self-iteration enabled=false -> true', verify: 'DATA_DIR/apply-marker.json fingerprint equals disk coreFingerprint' }
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, 'reload-request.json'), JSON.stringify(reload, null, 2), 'utf8'); reloadRequested = true } catch {}
    // v4.2 P0：重载也从「提示」变成「待办」，由 agent 下一轮自动执行，不问用户。
    try { enqueueReload({ from: markerFp, to: diskFp }) } catch {}
  }

  // 假设→实验自动衔接：test 里点名规则 id 的假设，自动跑同语料双跑差分并挂回证据。
  const experiments = []
  // 自动实验节流：读会话日志解压较重，最多每小时一次，避免 30/60 分钟巡检反复解压。
  const lastExpAt = (() => { try { const l = readFileSync(join(DATA_DIR, 'experiments.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean); return l.length ? JSON.parse(l[l.length - 1]).at : null } catch { return null } })()
  const canExperiment = !lastExpAt || (Date.now() - Date.parse(lastExpAt)) > 3600000
  const pending = canExperiment
    ? readHypotheses().filter((h) => h.status === 'registered' && !h.experiment && /R\d/.test(String(h.test ?? ''))).slice(0, 2)
    : []
  for (const h of pending) {
    const rule = /R\d/.exec(String(h.test))?.[0]
    if (!rule) continue
    try {
      const e = differenceExperiment({ texts: pickTexts({ limit: 80 }), disable: [rule], label: 'auto:' + h.id })
      attachExperiment(h.id, { id: e.id, at: e.at, changed: e.changed, rate: e.rate })
      experiments.push(e.id)
    } catch {}
  }
  // 原因台账：新候选先自动登记成假设（source=inspect-auto），保证「新发现的原因」不靠用户提醒也留痕；
  // 只有「自动修不了且 high/medium」的新候选才升级成巡检请求，避免每轮巡检都新开一条待办。
  const causes = planCauses({ candidates })
  const causeLog = recordCauses({ candidates })
  let req = null
  const backlog = diag.needsMoreEvidence
  if (request && causes.needsModel && !openRequests().length) {
    const brief = buildBrief({ probes, traceStats: traces, candidates, corrections: readCorrections() })
    req = requestHypothesis({ brief, reason: backlog >= 3 ? 'needs-more-evidence-backlog' : 'inspection' })
  }
  if (!causes.needsModel && openRequests().length) {
    // 没有需要模型分析的新原因：把遗留的待办自答关闭，防止待办堆积（本轮之前连续积压 3 条）。
    for (const r of openRequests()) closeRequest(r.id, 'answered')
  }

  // v4.2 P0：可修项入执行队列（白名单修掉的不算），队列由注入交给 agent 自动消费。
  let queued = []
  try {
    queued = enqueueCandidates(candidates.filter((c) => !repaired.includes(c.id)))
    pruneTasks()
  } catch {}

  const report = {
    at,
    candidates: candidates.length,
    diagnosed: diag.diagnosed,
    needsMoreEvidence: diag.needsMoreEvidence,
    repaired,
    reloadRequested,
    reload,
    experiments,
    anomalies: anomalies.deviations ?? [],
    openRequests: openRequests().length,
    requestId: req?.id ?? null,
    causes: causeLog.recorded,
    causesRequested: causes.requestable,
    tasks: queued.length,
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(join(DATA_DIR, 'inspect-report.json'), JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

if (process.argv[1]?.endsWith('inspect.mjs')) {
  console.log(JSON.stringify(inspect({ autoRepair: process.argv[2] !== '--dry' }), null, 2))
}
