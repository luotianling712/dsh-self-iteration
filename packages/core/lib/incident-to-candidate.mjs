// 事故 → 类别候选：把「已经出现的真实问题」自动转成「待补的检测项 + 自愈动作」候选。
// 来由（2026-12-31 用户口径）：系统 = DSH + 插件 + 助手自身；助手按问题修自身属系统自修。
// 所以不能每遇到一个新问题都要人写一条检查项——事故台账里已记录现象，这里把它转成候选，
// 进 class-candidates 队列，由下一轮按闸门实现并注册；同类问题随后由已有机制自动修。
import { existsSync, appendFileSync, readFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { readIncidents } from './incident.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'
import { enqueue } from './tasks.mjs'

export const QUEUE = join(WORKSPACE, 'logs', 'class-candidates.jsonl')

const dateOf = (iso) => (iso || new Date().toISOString()).slice(0, 10).replace(/-/g, '')

function readQueueRows(file) {
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

/** 从事故的 id/标题推断一个新类别名（必须不在既有 CATEGORIES 内，闸门会复核）。 */
function hypothesizeClass(inc) {
  const key = String(inc.id ?? '').toLowerCase()
  if (/credential|secret|key/.test(key)) return 'credential-resource-loss'
  if (/fingerprint|drift|sync/.test(key)) return 'install-copy-desync'
  if (/config|profile/.test(key)) return 'config-graph-broken'
  if (/data-root|memory/.test(key)) return 'userdata-root-loss'
  return 'incident-derived-' + (key.replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'unknown')
}

/** 事故 → 候选草案（字段对齐 class-candidates.mjs 的 REQUIRED）。 */
export function draftFromIncident(inc, { index = 1 } = {}) {
  const d = dateOf(inc.at)
  const ev = String(inc.evidence ?? '').slice(0, 300)
  return {
    id: 'class-' + d + '-' + String(index).padStart(3, '0'),
    proposedAt: (inc.at || new Date().toISOString()).slice(0, 10),
    source: 'model',
    phenomenon: [inc.title, inc.rootCause, ev ? '证据：' + ev : ''].filter(Boolean).join('；').slice(0, 500),
    classHypothesis: hypothesizeClass(inc),
    minimalRepro: '触发条件：' + String(inc.rootCause ?? inc.title ?? '').slice(0, 160) + '；再跑一次巡检，应重新报出该事故',
    draftInvariant: '此类资源既然曾被使用过，其消失就必须被巡检发现并尝试自愈，而不是等人报障',
    redSamples: [ev || inc.title || 'incident'],
    greenSamples: ['资源存在/状态正常时不应报出该事故'],
    status: 'proposed',
    incidentId: inc.id,
  }
}

/**
 * 扫 open 事故，把尚无候选条目的事故转成候选并追加进队列（幂等）。
 * 返回 { added: [ids], skipped, queue }。
 */
export function proposeFromIncidents({ incidents = null, queueFile = QUEUE } = {}) {
  const list = incidents ?? readIncidents()
  const open = list.filter((i) => i && i.status === 'open')
  const rows = readQueueRows(queueFile)
  const existing = new Set(rows.map((r) => r.id).filter(Boolean))
  const coveredIncidents = new Set(rows.map((r) => r.incidentId).filter(Boolean))
  const added = []
  if (!open.length) return { added, skipped: 0, queue: queueFile }
  mkdirSync(dirname(queueFile), { recursive: true })
  let seq = [...existing].filter((x) => x?.startsWith('class-')).length
  for (const inc of open) {
    const draft = draftFromIncident(inc, { index: ++seq })
    // 同一事故只生成一次：以 phenomenon 里的标题做去重，避免 id 序号漂移造成重复
    if (coveredIncidents.has(inc.id)) continue
    appendFileSync(queueFile, JSON.stringify(draft) + '\n', 'utf8')
    existing.add(draft.id)
    added.push(draft.id)
    // 候选不能只躺在队列里：入队「实现并注册」任务，下一轮按闸门落地
    try {
      enqueue({
        id: 'impl-candidate:' + draft.id,
        kind: 'runtime',
        severity: 'medium',
        title: '实现并注册类别候选 ' + draft.id + '（' + draft.classHypothesis + '）',
        evidence: 'logs/class-candidates.jsonl',
        action: 'implement-candidate',
        hint: '在 failure-pattern-probes.mjs 加探测器 + probe-selftest 加红绿用例 + gateCandidate 通过后置 adopted',
      })
    } catch {}
  }
  return { added, skipped: open.length - added.length, queue: queueFile }
}
/** 为队列里所有 status=proposed 的候选补齐「实现并注册」任务（幂等，覆盖历史遗留）。 */
export function enqueuePendingCandidates({ queueFile = QUEUE } = {}) {
  const rows = readQueueRows(queueFile).filter((r) => r && r.status === 'proposed')
  let queued = 0
  for (const r of rows) {
    try {
      enqueue({
        id: 'impl-candidate:' + r.id,
        kind: 'runtime',
        severity: 'medium',
        title: '实现并注册类别候选 ' + r.id + '（' + (r.classHypothesis ?? '?') + '）',
        evidence: 'logs/class-candidates.jsonl',
        action: 'implement-candidate',
        hint: '在 failure-pattern-probes.mjs 加探测器 + probe-selftest 加红绿用例 + gateCandidate 通过后置 adopted',
      })
      queued++
    } catch {}
  }
  return { queued, total: rows.length, queue: queueFile }
}