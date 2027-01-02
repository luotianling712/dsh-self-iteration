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
// 认领租约：同一任务在同一 TTL 内只能被一个会话执行，避免并发会话重复跑同一条待办。
const CLAIM_TTL_MS = 2 * 60000
// 同进程租约：自动交接会在同一个宿主进程里开新会话，旧会话认领的任务只该挡一个很短的窗口，
// 否则交接后新会话看不到、也不去领，任务就白等（这正是「租约内交接」的失效点）。
const SAME_PROCESS_TTL_MS = 30 * 1000
// 名下属主会话久未活动（关闭/交接未上报）时，任务可被其他会话回收，避免卡在死会话名下。
const STALE_ASSIGN_MS = 30 * 60000
const OPEN = new Set(['pending', 'running'])

/**
 * 认领是否仍在拦截本次查询。
 * 自己认领的不拦；同进程其他会话（交接产生的新会话）只挡 SAME_PROCESS_TTL_MS；
 * 跨进程（另一个 DSH 实例）按 CLAIM_TTL_MS 挡。
 */
function claimBlocks(t, { sessionId = null, pid = null, now = Date.now() } = {}) {
  if (!t.claimedBy || !sessionId || t.claimedBy === sessionId) return false
  const sameProcess = pid != null && t.claimedPid != null && Number(t.claimedPid) === Number(pid)
  const ttl = sameProcess ? SAME_PROCESS_TTL_MS : CLAIM_TTL_MS
  const age = now - (t.claimAt ?? 0)
  // 时钟回拨/记录时间在未来（age<0）不能把任务永久锁死：一律按过期处理放行。
  // 故障矩阵 2027-01-02 实测：claimAt 在未来时任务既不可见也不可接管，等于永久卡住。
  if (age < 0) return false
  return age < ttl
}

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

/**
 * 待办层：带 sessionId 时只返回「归属本会话」的任务。
 * 无主池里的任务不广播给会话，由会话在 turn/end 时自己认领（claimInbox）——
 * 这是「每个会话只认领属于自己的任务」的结构性隔离，不再靠可见性+抢占补救。
 * 不带 sessionId（巡检子进程/CLI）仍看全量，供巡检与人工排查。
 */
export function pendingTasks({ limit = 10, sessionId = null } = {}) {
  return latestTasks()
    .filter((t) => OPEN.has(t.status))
    .filter((t) => !sessionId || t.assignee === sessionId)
    .slice(-limit)
}

/**
 * 会话自己认领待办：把无主池（或名下属主会话久未活动）的任务移入本会话层。
 * 乐观 CAS：追加后回读最新行，只有归属确实写成本会话才算认领成功，避免两会话同时认领。
 */
export function claimInbox({ sessionId = null, pid = null, limit = 2, maxStaleMs = STALE_ASSIGN_MS } = {}) {
  if (!sessionId) return []
  const now = Date.now()
  const pool = latestTasks().filter((t) => {
    if (!OPEN.has(t.status)) return false
    if (t.assignee === sessionId) return false
    if (!t.assignee) return true
    const age = now - (t.assignedAt ?? t.at ?? 0)
    // 时钟回拨/记录时间在未来（age<0）不能把任务永久锁在死会话名下：按已过期处理，允许回收。
    if (age < 0) return true
    return age > maxStaleMs
  })
  const claimed = []
  for (const t of pool.slice(0, limit)) {
    append({ ...t, at: now, assignee: sessionId, assignedAt: now, assignedPid: pid })
    const latest = latestTasks().find((x) => x.id === t.id)
    if (latest && latest.assignee === sessionId) claimed.push(t.id)
  }
  return claimed
}

/** 会话结束/交接：把该会话名下未完成的任务退回无主池，交给下一个活跃会话认领。 */
export function releaseSession(sessionId = null) {
  if (!sessionId) return 0
  let n = 0
  for (const t of latestTasks().filter((x) => OPEN.has(x.status) && x.assignee === sessionId)) {
    append({ ...t, at: Date.now(), assignee: null, assignedAt: 0 })
    n += 1
  }
  return n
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
export function enqueue({ id, kind = 'runtime', severity = 'medium', title = '', evidence = '', action = null, hint = null, checks = [], file = null, assignee = (process.env.DSH_SELF_ITERATION_ASSIGNEE || null) } = {}) {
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
    // 归属会话：巡检子进程由宿主传 DSH_SELF_ITERATION_ASSIGNEE；没有归属就落在无主池，
    // 由会话在处理完自己那一轮（turn/end）时主动认领（claimInbox），不跨会话广播。
    assignee: assignee || null, assignedAt: assignee ? now : 0,
  }
  append(row)
  return { id: tid }
}

/** 候选批量入队：只收 agent 才能处理、且不低危的项。 */
export function enqueueCandidates(candidates = [], { assignee = (process.env.DSH_SELF_ITERATION_ASSIGNEE || null) } = {}) {
  const queued = []
  for (const c of candidates) {
    if (c.autoFixable || !c.needsConfirm && !['high', 'medium'].includes(c.severity) && c.kind !== 'invariant' && c.kind !== 'delivery') continue
    if (c.severity === 'low' || c.severity === 'advisory') continue
    const r = enqueue({ id: c.id, kind: c.kind, severity: c.severity, title: c.title, evidence: c.evidence, action: actionOf(c), hint: hintOf(c), checks: c.checks ?? [], assignee })
    if (r.id && !r.skipped) queued.push(r.id)
  }
  return queued
}

/** 告警形状签名：去掉实测数字（读数每次巡检都可能变），同一失败形状签名稳定。 */
export function taskSignature(title = '') {
  return String(title).replace(/\d+(?:\.\d+)?/g, '#')
}

/** 队列里的待重载任务（apply-marker 与磁盘不一致时由巡检写入）。 */
export function enqueueReload({ from, to, assignee = (process.env.DSH_SELF_ITERATION_ASSIGNEE || null) } = {}) {
  return enqueue({
    id: 'host-fingerprint', kind: 'runtime', severity: 'high',
    title: `宿主内存代码落后磁盘（${from ?? '?'} ≠ ${to ?? '?'}）`, evidence: 'apply-marker.json',
    action: 'reload', hint: hintOf({ id: 'host-fingerprint' }), assignee,
  })
}

export function markRunning(id, arg = '') {
  const opts = typeof arg === 'string' ? { detail: arg } : (arg || {})
  const sessionId = opts.sessionId ?? null
  const pid = opts.pid ?? null
  const t = latestTasks().find((x) => x.id === id)
  if (!t) return { ok: false, error: 'unknown-task' }
  const now = Date.now()
  // 层外任务拒绝领取：必须先由 claimInbox 把任务移入本会话层，才能 running。
  if (sessionId && t.assignee && t.assignee !== sessionId) {
    return { ok: false, error: 'not-assigned-to-you', assignee: t.assignee }
  }
  // 层内二次抢占：同一会话并发（多步/多 agent）时仍挡 TTL 内的重复执行。
  if (t.status === 'running' && claimBlocks(t, { sessionId, pid, now })) {
    return { ok: false, error: 'claimed-by-other', claimedBy: t.claimedBy }
  }
  append({
    ...t, at: now, status: 'running', attempts: (t.attempts ?? 0) + 1,
    // 直接 running 而未先 claimInbox 时，也把归属落到本会话，保证层内一致。
    assignee: sessionId ?? t.assignee ?? null,
    assignedAt: (t.assignee === sessionId ? (t.assignedAt ?? now) : (sessionId ? now : (t.assignedAt ?? 0))),
    claimedBy: sessionId ?? t.claimedBy ?? null, claimAt: now,
    claimedPid: pid ?? t.claimedPid ?? null,
    detail: String(opts.detail ?? '').slice(0, 300),
  })
  return { ok: true, task: t }
}

export function markDone(id, { verified = true, detail = '', adjudicated = false, sessionId = null, pid = null, force = false } = {}) {
  const t = latestTasks().find((x) => x.id === id)
  if (!t) return { ok: false, error: 'unknown-task' }
  // 层外写回同样拒绝：只有归属本会话（或 CLI/子进程不带 sessionId）才能写回。
  if (!force && sessionId && t.assignee && t.assignee !== sessionId) {
    return { ok: false, error: 'not-assigned-to-you', assignee: t.assignee }
  }
  // 写回也要认归属：抢占只拦领取、不拦写回时，别的会话能把别人正在跑的任务直接置 done
  // （2027-01-02 实测：本会话覆盖了 session-8b25a9d5 的 running）。CLI/子进程不带 sessionId，不受影响。
  if (!force && sessionId && claimBlocks(t, { sessionId, pid })) {
    return { ok: false, error: 'claimed-by-other', claimedBy: t.claimedBy }
  }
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

export function markFailed(id, { error = '', sessionId = null, pid = null } = {}) {
  return markDone(id, { verified: false, detail: error, sessionId, pid })
}

/** 注入用文本：只告诉 agent 队列里有什么、怎么收尾，不对用户广播过程。 */
export function tasksText({ limit = 6, sessionId = null, pid = null } = {}) {
  const open = pendingTasks({ limit, sessionId, pid })
  if (!open.length) return ''
  // 2027-01-02：待办标题里的读数（如「injectedCount: 137 > 130」）是入队当时的巡检快照，
  // 注入时极易被当成现值——实测复跑已绿、注入仍在报旧红。给每条带年龄，并统一声明要复跑。
  const ageLabel = (t) => {
    const ms = Number(t.at ?? 0) > 0 ? Date.now() - Number(t.at) : -1
    if (ms < 0) return '年龄未知'
    const m = Math.round(ms / 60000)
    if (m < 60) return `${m}分钟前入队`
    const h = Math.round(m / 60)
    return h < 48 ? `${h}小时前入队` : `${Math.round(h / 24)}天前入队`
  }
  const items = open.map((t) => `- ${t.id}｜${t.action}｜${t.title}（${ageLabel(t)}）`).join('\n')
  // 措辞边界（2027-01-02）：待办层结构下，无主任务不广播；会话在结束自己那一轮时认领，
  // 因此这里只列「归属本会话」的任务，且不写「先逐条执行再继续本任务」这类硬打断。
  return `【自迭代待办】${open.length} 条待执行（不需要询问用户，用户零干涉）：先完成当前用户任务，空闲时再处理。\n${items}\n读数口径：标题里的数值是入队时的巡检快照，执行前先复跑核实现值（closeout --json / 对应检查 CLI），过期读数不得当结论。\n执行约定：用 tasks.mjs running <id> 领取（任务须已归属本会话；无主任务由本会话在轮结束时认领）；修代码走 repair.mjs startPatch（影子+检查+回滚点）；重载直接执行 hint 里的 plugin_manager 命令并核 apply-marker；完成/失败都写回 tasks.mjs done/failed <id>；裁决不追写 adjudicate <id>（同形状不再回灌）；全程只报结果，不逐步汇报。`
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
  else if (cmd === 'text') console.log(tasksText({ sessionId: process.env.DSH_SESSION_ID ?? null, pid: process.pid }))
  else if (cmd === 'running') console.log(JSON.stringify(markRunning(arg, { sessionId: process.env.DSH_SESSION_ID ?? null, pid: process.pid })))
  else if (cmd === 'done') console.log(JSON.stringify(markDone(arg, { verified: true, detail: process.argv[4] ?? '' })))
  else if (cmd === 'adjudicate') console.log(JSON.stringify(adjudicate(arg, { detail: process.argv[4] ?? '' })))
  else if (cmd === 'failed') console.log(JSON.stringify(markFailed(arg, { error: process.argv[4] ?? '' })))
  else if (cmd === 'prune') console.log(JSON.stringify(pruneTasks()))
  else console.log('usage: tasks.mjs list|text|running|done|adjudicate|failed|prune <id> [detail]')
}
