#!/usr/bin/env node
// P0（v4.2）：执行队列。巡检/诊断发现的可修项不再只写成「needs-confirm 提示给人看」，
// 而是落成 task；宿主把待办注入给 agent，agent 在下一轮按序执行并写回状态。
// 设计口径：只有「自动白名单修不了的项」才进队列；同 id 幂等；停机线 24h 内同 id 失败 3 次即 dropped。
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const TASKS = join(DATA_DIR, 'tasks.jsonl')
const STOPLINE_COUNT = 3
const STOPLINE_MS = 24 * 3600000
const OPEN = new Set(['pending', 'running'])

const rows = () => {
  if (!existsSync(TASKS)) return []
  const out = []
  for (const l of readFileSync(TASKS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) {
    try { out.push(JSON.parse(l)) } catch {}
  }
  return out
}
const append = (row) => { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(TASKS, JSON.stringify(row) + '\n', 'utf8') }

/** 每个任务取最后一行作为当前状态。 */
export function latestTasks() {
  const byId = new Map()
  for (const r of rows()) byId.set(r.id, r)
  return [...byId.values()]
}

export function pendingTasks({ limit = 10 } = {}) {
  return latestTasks().filter((t) => OPEN.has(t.status)).slice(-limit)
}

function recentFailures(id, now) {
  return rows().filter((r) => r.id === id && r.status === 'failed' && now - (r.at ?? 0) < STOPLINE_MS).length
}

function actionOf(c) {
  if (c.id === 'host-fingerprint') return 'reload'
  if (c.id === 'data-root-lost' || c.id === 'memory-missing' || c.id === 'config-missing') return 'restore'
  if (c.kind === 'invariant') return 'fix'
  return 'inspect'
}

function hintOf(c) {
  if (c.id === 'host-fingerprint') return '执行 plugin_manager set_plugin include:self-iteration enabled=false -> true，再读 apply-marker.json 确认 loaded==磁盘 coreFingerprint()'
  if (c.id === 'data-root-lost' || c.id === 'memory-missing' || c.id === 'config-missing') return '先跑 probes.mjs 与 data-root 检测，确认是真丢失还是探测误报；真丢失从镜像恢复（只补缺失文件）'
  if (c.kind === 'invariant') return '读失败项证据与 strategies，复跑不变量与回测；修规则或数据后跑 npm test'
  if (c.kind === 'delivery') return '读 ci-status.json 与 Actions annotation，本地复现后修；属邻近层，只记录'
  return '按 diagnose.mjs 的结构化诊断与最小复现验证根因，再决定修法'
}

/** 入队。返回 {id} 或 {skipped}。 */
export function enqueue({ id, kind = 'runtime', severity = 'medium', title = '', evidence = '', action = null, hint = null, checks = [], file = null } = {}) {
  const tid = String(id)
  const now = Date.now()
  const latest = latestTasks().find((t) => t.id === tid)
  if (latest && OPEN.has(latest.status)) return { skipped: 'duplicate', id: tid }
  // 已裁决「不追」：同 id 且告警形状（标题去数字后的签名）未变，不再回灌进队列。
  // 根因（2026-12-31）：done 不算 OPEN，巡检每 60 分钟重新入队同样的 hub advisory，
  // 上一轮刚写回「不追」下一轮又出现。只有读数变化不算新形状；出现新越线才重新入队。
  if (latest && latest.status === 'done' && latest.adjudicated === true
    && (latest.adjudicatedSignature ?? taskSignature(latest.title)) === taskSignature(title)) {
    return { skipped: 'adjudicated', id: tid }
  }
  if (recentFailures(tid, now) >= STOPLINE_COUNT) return { skipped: 'stopline', id: tid }
  const row = {
    id: tid, at: now, kind, severity, title: String(title).slice(0, 300), evidence: String(evidence).slice(0, 500),
    action, hint, checks, file, status: 'pending', attempts: 0, detail: '',
  }
  append(row)
  return { id: tid }
}

/** 候选批量入队：只收 agent 才能处理、且不低危的项。 */
export function enqueueCandidates(candidates = []) {
  const queued = []
  for (const c of candidates) {
    if (c.autoFixable || !c.needsConfirm && !['high', 'medium'].includes(c.severity) && c.kind !== 'invariant' && c.kind !== 'delivery') continue
    if (c.severity === 'low' || c.severity === 'advisory') continue
    const r = enqueue({ id: c.id, kind: c.kind, severity: c.severity, title: c.title, evidence: c.evidence, action: actionOf(c), hint: hintOf(c), checks: c.checks ?? [] })
    if (r.id && !r.skipped) queued.push(r.id)
  }
  return queued
}

/** 告警形状签名：去掉实测数字（读数每次巡检都可能变），同一失败形状签名稳定。 */
export function taskSignature(title = '') {
  return String(title).replace(/\d+(?:\.\d+)?/g, '#')
}

/** 队列里的待重载任务（apply-marker 与磁盘不一致时由巡检写入）。 */
export function enqueueReload({ from, to } = {}) {
  return enqueue({
    id: 'host-fingerprint', kind: 'runtime', severity: 'high',
    title: `宿主内存代码落后磁盘（${from ?? '?'} ≠ ${to ?? '?'}）`, evidence: 'apply-marker.json',
    action: 'reload', hint: hintOf({ id: 'host-fingerprint' }),
  })
}

export function markRunning(id, detail = '') {
  const t = latestTasks().find((x) => x.id === id)
  if (!t) return { ok: false, error: 'unknown-task' }
  append({ ...t, at: Date.now(), status: 'running', attempts: (t.attempts ?? 0) + 1, detail: String(detail).slice(0, 300) })
  return { ok: true, task: t }
}

export function markDone(id, { verified = true, detail = '', adjudicated = false } = {}) {
  const t = latestTasks().find((x) => x.id === id)
  if (!t) return { ok: false, error: 'unknown-task' }
  const row = { ...t, at: Date.now(), status: verified ? 'done' : 'failed', detail: String(detail).slice(0, 500) }
  if (adjudicated && verified) {
    row.adjudicated = true
    row.adjudicatedAt = row.at
    row.adjudicatedSignature = taskSignature(t.title)
  }
  append(row)
  return { ok: true }
}

/** 裁决「不追」：done + 持久标记；同 id 同形状不再回灌，出现新形状才重新入队。 */
export function adjudicate(id, { detail = '' } = {}) {
  return markDone(id, { verified: true, detail, adjudicated: true })
}

export function markFailed(id, { error = '' } = {}) {
  return markDone(id, { verified: false, detail: error })
}

/** 注入用文本：只告诉 agent 队列里有什么、怎么收尾，不对用户广播过程。 */
export function tasksText({ limit = 6 } = {}) {
  const open = pendingTasks({ limit })
  if (!open.length) return ''
  const items = open.map((t) => `- ${t.id}｜${t.action}｜${t.title}`).join('\n')
  return `【自迭代待办】${open.length} 条待执行（不需要询问用户，用户零干涉）：先逐条执行再继续本任务。\n${items}\n执行约定：用 tasks.mjs running <id> 领取；修代码走 repair.mjs startPatch（影子+检查+回滚点）；重载直接执行 hint 里的 plugin_manager 命令并核 apply-marker；完成/失败都写回 tasks.mjs done/failed <id>；裁决不追写 adjudicate <id>（同形状不再回灌）；全程只报结果，不逐步汇报。`
}

/** 清理：done/failed 超过 7 天、且保留最近 200 条。 */
export function pruneTasks({ maxAgeMs = 7 * 24 * 3600000, keep = 200 } = {}) {
  const all = rows()
  const kept = all.filter((r) => !(r.status === 'done' && Date.now() - (r.at ?? 0) > maxAgeMs))
  const tail = kept.slice(-keep)
  writeFileSync(TASKS, tail.map((r) => JSON.stringify(r)).join('\n') + (tail.length ? '\n' : ''), 'utf8')
  return { before: all.length, after: tail.length }
}

if (process.argv[1]?.endsWith('tasks.mjs')) {
  const cmd = process.argv[2] || 'list'
  const arg = process.argv[3]
  if (cmd === 'list') console.log(JSON.stringify({ pending: pendingTasks({ limit: 50 }), latest: latestTasks().slice(-10) }, null, 2))
  else if (cmd === 'text') console.log(tasksText())
  else if (cmd === 'running') console.log(JSON.stringify(markRunning(arg)))
  else if (cmd === 'done') console.log(JSON.stringify(markDone(arg, { verified: true, detail: process.argv[4] ?? '' })))
  else if (cmd === 'adjudicate') console.log(JSON.stringify(adjudicate(arg, { detail: process.argv[4] ?? '' })))
  else if (cmd === 'failed') console.log(JSON.stringify(markFailed(arg, { error: process.argv[4] ?? '' })))
  else if (cmd === 'prune') console.log(JSON.stringify(pruneTasks()))
  else console.log('usage: tasks.mjs list|text|running|done|adjudicate|failed|prune <id> [detail]')
}
