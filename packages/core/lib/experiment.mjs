#!/usr/bin/env node
// G2 实验式诊断执行器：同批真实语料 + 只改一个变量（禁用/启用一条规则）→ 比较策略输出差异。
// 与证据式诊断的区别：先改变量再跑，用输出差异证实或否证「这条规则在这里是否起作用」。
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { findSessionLogs, decodeZstdMultiFrame } from './corrections.mjs'
import { deriveStrategy } from './strategy.mjs'
import { readProfile } from './profile.mjs'
import { isSystemUserText } from './signals.mjs'

export const EXPERIMENTS = join(DATA_DIR, 'experiments.jsonl')
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10)

/** 从真实会话日志抽用户消息作为实验语料（只读，与回测同源）。 */
export function pickTexts({ limit = 120, logs = null } = {}) {
  const paths = logs ?? findSessionLogs()
  const texts = []
  for (const p of paths) {
    let evs = []
    try {
      evs = decodeZstdMultiFrame(readFileSync(p)).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { continue }
    for (const e of evs) {
      if (e.type !== 'user/message' || e.data?.source?.kind !== 'user') continue
      const txt = (e.data?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join(' ').trim()
      if (!txt || isSystemUserText(txt)) continue
      texts.push(txt)
      if (texts.length >= limit) return texts
    }
  }
  return texts
}

/** 双跑差分：同文本，一次正常、一次禁用指定规则；输出规则 id 差异。落 experiments.jsonl。 */
export function differenceExperiment({ texts = [], disable = ['R7'], label = '', persist = true } = {}) {
  const profile = readProfile()
  const off = Object.fromEntries(disable.map((id) => [id, { status: 'disabled' }]))
  const rows = texts.map((t) => {
    const a = deriveStrategy(profile, t, { ruleStatus: {} })
    const b = deriveStrategy(profile, t, { ruleStatus: off })
    return { text: String(t).slice(0, 60), on: a.ruleIds, off: b.ruleIds, diff: a.ruleIds.join('|') !== b.ruleIds.join('|') }
  })
  const diffs = rows.filter((r) => r.diff)
  const rec = {
    id: 'exp-' + hash(label + disable.join(',') + Date.now()),
    at: new Date().toISOString(),
    label,
    disable,
    corpus: rows.length,
    changed: diffs.length,
    rate: +(diffs.length / Math.max(rows.length, 1)).toFixed(3),
    samples: diffs.slice(0, 8),
    method: 'same-corpus twin-run: rule switch as the single changed variable',
  }
  if (persist) { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(EXPERIMENTS, JSON.stringify(rec) + '\n', 'utf8') }
  return rec
}

if (process.argv[1]?.endsWith('experiment.mjs')) {
  const args = process.argv.slice(2)
  const disable = (args.includes('--disable') ? args[args.indexOf('--disable') + 1] : 'R7').split(',').filter(Boolean)
  const limit = Number(args.includes('--limit') ? args[args.indexOf('--limit') + 1] : 120)
  const texts = pickTexts({ limit })
  console.log(JSON.stringify(differenceExperiment({ texts, disable, label: 'cli' }), null, 2))
}
