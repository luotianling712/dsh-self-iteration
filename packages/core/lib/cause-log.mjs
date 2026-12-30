#!/usr/bin/env node
// 原因台账：巡检每轮都会发现候选，这里负责「看过就留痕」——新候选自动登记成假设，
// 只把「自动修不了且需要模型分析」的新候选升级成巡检请求（避免每轮都新开待办）。
// 来由（2026-12-30）：用户纠正「之前未记载、新发现的原因还要我提醒」——
// 旧实现里插件只写请求，不写假设；假设要靠会话模型读简报手工登记，没人提醒就不留痕。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { registerHypothesis } from './hypothesize.mjs'

export const CAUSE_STATE = join(DATA_DIR, 'request-state.json')
const KEEP = 200

export function readCauseState() {
  try {
    const s = JSON.parse(readFileSync(CAUSE_STATE, 'utf8'))
    return { seen: Array.isArray(s.seen) ? s.seen : [] }
  } catch { return { seen: [] } }
}
export function writeCauseState(s) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(CAUSE_STATE, JSON.stringify(s, null, 2), 'utf8')
}

/** 只读规划：哪些候选是新的、哪些需要模型分析（自动修不了的 high/medium）。 */
export function planCauses({ candidates = [], seen = null } = {}) {
  const st = seen ? { seen } : readCauseState()
  const seenSet = new Set(st.seen)
  const fresh = candidates.filter((c) => !seenSet.has(c.id))
  const requestable = fresh.filter((c) => c.autoFixable !== true && (c.severity === 'high' || c.severity === 'medium'))
  return {
    fresh: fresh.map((c) => c.id),
    requestable: requestable.map((c) => c.id),
    needsModel: requestable.length > 0,
  }
}

/** 把新候选登记成假设（source=inspect-auto），并推进 seen；同 id 不会重复登记。 */
export function recordCauses({ candidates = [], seen = null, at = new Date().toISOString() } = {}) {
  const st = seen ? { seen } : readCauseState()
  const seenSet = new Set(st.seen)
  const recorded = []
  for (const c of candidates) {
    if (seenSet.has(c.id)) continue
    seenSet.add(c.id)
    const h = registerHypothesis({
      phenomenon: `${c.title}（候选 ${c.id}，${c.severity ?? 'unknown'}）`,
      layer: c.kind ?? 'unknown',
      prediction: String(c.rootCause ?? '').slice(0, 300),
      test: c.autoFixable ? `修复动作 ${c.fixer ?? '?'} 执行后候选 ${c.id} 应消失` : '无自动修复，需模型按竞争假设分析',
      source: 'inspect-auto',
      at,
    })
    recorded.push(h.id)
  }
  const next = { seen: [...seenSet].slice(-KEEP) }
  writeCauseState(next)
  return { recorded, seen: next.seen }
}
