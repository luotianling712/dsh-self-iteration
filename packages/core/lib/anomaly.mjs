#!/usr/bin/env node
// G1 未预设类别发现器：不依赖手写候选清单，用稳健统计（median/MAD）找「轨迹分布偏离历史基线」。
// 纯本地计算、零模型调用；偏离本身不等于故障，只产出候选，交给 diagnose/假设生成解读。
import { readTraces } from './trace.mjs'
import { readSignals } from './signals.mjs'

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b)
  if (!s.length) return 0
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const METRICS = {
  steps: (r) => r.steps ?? 0,
  retries: (r) => r.retries ?? 0,
  failedCalls: (r) => r.failedCalls ?? 0,
  slowestMs: (r) => r.slowestMs ?? 0,
}

/** 检测最近 recent 轮相对历史窗口（默认前 200 轮）的稳健偏离。 */
export function detectAnomalies({ rows = null, recent = 10, baselineSize = 200, zThreshold = 3 } = {}) {
  const list = rows ?? readTraces(500)
  if (list.length < recent + 30) return { ok: false, reason: 'insufficient-history', samples: list.length, deviations: [] }
  const tail = list.slice(-recent)
  const base = list.slice(0, list.length - recent).slice(-baselineSize)
  const deviations = []
  for (const [name, fn] of Object.entries(METRICS)) {
    const bv = base.map(fn)
    const med = median(bv)
    const mad = median(bv.map((v) => Math.abs(v - med)))
    // MAD 下限 1，避免全零基线把微小差异放大成天文 z。
    const spread = Math.max(mad, 1)
    const recentMed = median(tail.map(fn))
    const z = (0.6745 * (recentMed - med)) / spread
    if (Math.abs(z) >= zThreshold) {
      deviations.push({ metric: name, recent: recentMed, baseline: med, mad, z: +z.toFixed(2), direction: z > 0 ? 'up' : 'down' })
    }
  }
  return { ok: true, samples: list.length, recent: tail.length, baseline: base.length, deviations }
}

if (process.argv[1]?.endsWith('anomaly.mjs')) {
  console.log(JSON.stringify(detectAnomalies(), null, 2))
}

// v4.2 P2：按任务类型的场景基线。全局基线把「读文件」和「跑长任务」混在一起，
// 一个慢任务就能把整体拉红；按 signals 的 task 分组比较，才判得准。
const SIGNAL_METRICS = {
  durationMs: (r) => r.durationMs ?? 0,
  toolFailures: (r) => r.toolFailures ?? 0,
  events: (r) => r.events ?? 0,
}

export function detectTaskAnomalies({ rows = null, recentPerTask = 5, minHistory = 15, zThreshold = 3 } = {}) {
  const list = rows ?? readSignals(800)
  if (list.length < minHistory + recentPerTask) return { ok: false, reason: 'insufficient-history', samples: list.length, deviations: [] }
  const groups = new Map()
  for (const r of list) {
    const t = r.task ?? 'unknown'
    if (!groups.has(t)) groups.set(t, [])
    groups.get(t).push(r)
  }
  const deviations = []
  for (const [task, rs] of groups) {
    if (rs.length < minHistory + recentPerTask) continue
    const tail = rs.slice(-recentPerTask)
    const base = rs.slice(0, rs.length - recentPerTask).slice(-200)
    for (const [name, fn] of Object.entries(SIGNAL_METRICS)) {
      const bv = base.map(fn)
      const med = median(bv)
      const mad = median(bv.map((v) => Math.abs(v - med)))
      // 基线全同值（mad=0）时任何波动都会被放大成天文 z；这类场景不判，避免小样本误报。
      if (mad === 0) continue
      const spread = Math.max(mad, 1)
      const recent = median(tail.map(fn))
      const z = (0.6745 * (recent - med)) / spread
      if (Math.abs(z) >= zThreshold) {
        deviations.push({ task, metric: name, recent, baseline: med, mad, z: +z.toFixed(2), direction: z > 0 ? 'up' : 'down' })
      }
    }
  }
  return { ok: true, samples: list.length, tasks: groups.size, deviations }
}
