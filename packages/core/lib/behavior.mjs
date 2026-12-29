#!/usr/bin/env node
// 行为域：把日常使用中的四类行为事件（纠正 / 工具失败 / 重试 / 返工）结构化沉淀，
// 并生成行为判据：同一纠正短语在 3 轮内重现 = 机制失效（blocking）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

const EVENTS = join(DATA_DIR, 'behavior-events.jsonl')
const REPORT = join(DATA_DIR, 'behavior-report.json')

/** 从纠正台账与会话正文片段抽取行为事件（只读，幂等追加）。 */
export function collectBehaviorEvents(opts = {}) {
  const ledger = opts.ledger || join(DATA_DIR, 'corrections.jsonl')
  const now = Date.now()
  const events = []
  if (existsSync(ledger)) {
    for (const line of readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const r = JSON.parse(line)
        if (r.seq == null) continue
        events.push({
          at: r.at || now,
          kind: 'correction',
          cue: r.snippet || r.cue || '',
          sessionId: r.sessionId || '',
          seq: r.seq,
          status: r.status || 'closed',
        })
      } catch {}
    }
  }
  // 从会话正文补采工具失败/重试/返工（仅在提供片段时；不解码全量会话，避免开销）。
  for (const s of opts.signals ?? []) {
    if (!s?.text) continue
    const kind = /error|失败|exit code|异常/.test(s.text) ? 'tool-failure'
      : /重试|再试|retry/.test(s.text) ? 'retry'
      : /返工|重写|重做/.test(s.text) ? 'rework' : null
    if (kind) events.push({ at: s.at || now, kind, cue: String(s.text).slice(0, 120), sessionId: s.sessionId || '' })
  }
  return events
}

/** 同一纠正 cue 在 3 轮（3 个事件序号窗口）内重现 → 机制失效。 */
export function judgeBehavior(events, window = 3) {
  const corrections = events.filter((e) => e.kind === 'correction' && e.cue)
  const byCue = new Map()
  for (const e of corrections) {
    const key = String(e.cue).trim().slice(0, 40)
    const list = byCue.get(key) ?? []
    list.push(e)
    byCue.set(key, list)
  }
  const repeats = []
  for (const [cue, list] of byCue) {
    for (let i = 1; i < list.length; i += 1) {
      const gap = (list[i].seq ?? i) - (list[i - 1].seq ?? i - 1)
      if (gap <= window) repeats.push({ cue, prev: list[i - 1].seq, curr: list[i].seq, gap })
    }
  }
  return {
    ok: repeats.length === 0,
    events: events.length,
    byKind: events.reduce((a, e) => ((a[e.kind] = (a[e.kind] ?? 0) + 1), a), {}),
    repeats,
    statement: repeats.length
      ? `机制失效：${repeats.map((r) => r.cue + '（' + r.gap + ' 轮内重现）').join('；')}`
      : '无 3 轮内重复纠正',
  }
}

export function behaviorCheck(opts = {}) {
  const events = collectBehaviorEvents(opts)
  if (opts.persist !== false) {
    mkdirSync(DATA_DIR, { recursive: true })
    const existing = existsSync(EVENTS) ? readFileSync(EVENTS, 'utf8').trim().split('\n').filter(Boolean) : []
    const seen = new Set(existing.map((l) => { try { return JSON.parse(l).seq + '|' + JSON.parse(l).kind } catch { return '' } }))
    const fresh = events.filter((e) => !seen.has((e.seq ?? '') + '|' + e.kind))
    if (fresh.length) appendFileSync(EVENTS, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  }
  const verdict = judgeBehavior(events)
  if (opts.persist !== false) {
    mkdirSync(DATA_DIR, { recursive: true })
    writeFileSync(REPORT, JSON.stringify({ ...verdict, checkedAt: new Date().toISOString() }, null, 2), 'utf8')
  }
  return { ...verdict, eventsFile: EVENTS, reportFile: REPORT }
}

if (process.argv[1]?.endsWith('behavior.mjs')) {
  const r = behaviorCheck()
  console.log(JSON.stringify(r, null, 2))
  if (!r.ok) process.exitCode = 2
}
