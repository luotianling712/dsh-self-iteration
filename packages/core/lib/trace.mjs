#!/usr/bin/env node
// B 阶段（v4.1）：轨迹级观测。记录每轮的工具序列、耗时、重试、失败，供诊断与假设生成引用。
// 与 signals（轮级统计）互补：signals 回答“这轮有多重”，traces 回答“这轮怎么做的、哪步慢/错”。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const TRACES = join(DATA_DIR, 'traces.jsonl')
const nowMs = () => Date.now()
const rows = (f) => {
  try {
    return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}
const key = (s) => String((s && s.id) ?? s ?? 'unknown')

// 每会话的内存态：本轮工具调用与耗时；不落盘，turn/end 时汇总成一行。
const state = new Map()

export function onTraceEvent(session, event) {
  if (!event) return null
  const k = key(session)
  let st = state.get(k)
  if (!st) {
    st = { startedAt: nowMs(), calls: [], pending: new Map(), failures: 0 }
    state.set(k, st)
  }
  if (event.type === 'tool/call') {
    const tool = event.data?.name ?? 'unknown'
    st.pending.set(tool, nowMs())
    st.calls.push({ tool, at: nowMs(), seq: event.seq ?? null })
    return null
  }
  if (event.type === 'tool/result') {
    const tool = event.data?.name ?? null
    const last = st.calls[st.calls.length - 1]
    let start = tool ? st.pending.get(tool) : (last ? st.pending.get(last.tool) : null)
    if (start != null) { const dur = nowMs() - start; st.pending.delete(tool ?? (last && last.tool)); if (last) { last.ms = dur; last.failed = event.data?.error !== undefined } }
    if (event.data?.error !== undefined) st.failures += 1
    return null
  }
  if (event.type === 'turn/end') {
    const tools = st.calls.map((c) => c.tool)
    const retries = tools.length - new Set(tools).size
    const slowest = st.calls.reduce((a, c) => Math.max(a, c.ms ?? 0), 0)
    const rec = {
      at: new Date().toISOString(),
      sessionId: k,
      steps: st.calls.length,
      tools,
      retries,
      failedCalls: st.failures,
      slowestMs: slowest,
      turnMs: nowMs() - st.startedAt,
    }
    state.set(k, { startedAt: nowMs(), calls: [], pending: new Map(), failures: 0 })
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      appendFileSync(TRACES, JSON.stringify(rec) + '\n', 'utf8')
      // 轮转：轨迹最多留 2000 轮，纯本地增长有上限。
      const lines = readFileSync(TRACES, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      if (lines.length > 2000) writeFileSync(TRACES, lines.slice(-2000).join('\n') + '\n', 'utf8')
    } catch {}
    return rec
  }
  return null
}

export function readTraces(limit = 100) {
  return rows(TRACES).slice(-limit)
}

export function traceStats(limit = 50) {
  const list = readTraces(limit)
  const calls = list.reduce((a, r) => a + (r.steps ?? 0), 0)
  const failures = list.reduce((a, r) => a + (r.failedCalls ?? 0), 0)
  const retries = list.reduce((a, r) => a + (r.retries ?? 0), 0)
  const slowestMs = list.reduce((a, r) => Math.max(a, r.slowestMs ?? 0), 0)
  const avgSteps = list.length ? +(calls / list.length).toFixed(2) : 0
  const slow = list.map((r) => r.slowestMs ?? 0).filter((x) => x > 0).sort((a, b) => a - b)
  const pick = (p) => (slow.length ? slow[Math.min(slow.length - 1, Math.floor(p * slow.length))] : 0)
  return {
    turns: list.length, calls, failures, retries, slowestMs, avgSteps,
    failureRate: +(failures / Math.max(calls, 1)).toFixed(3),
    p50Ms: pick(0.5), p95Ms: pick(0.95), maxMs: slow.length ? slow[slow.length - 1] : 0,
  }
}

if (process.argv[1]?.endsWith('trace.mjs')) {
  console.log(JSON.stringify({ stats: traceStats(), recent: readTraces(10) }, null, 2))
}
