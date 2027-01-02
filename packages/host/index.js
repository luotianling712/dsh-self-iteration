// 自迭代宿主：每轮结束自动跑「机检 + 纠正台账」，并把未闭环状态注入 systemPrompt。
// 注入 API 依据 memory-hub 用法：ctx.systemPrompt.section({ name, order, text: (context) => string })。
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { record } from '../core/lib/corrections.mjs'
import { WORKSPACE, hostCoreFingerprint } from '../core/lib/domains/hub/hub-metrics.mjs'
import { CLOSEOUT } from '../core/lib/domains/hub/hub-metrics.mjs'
import { recordEvent, isSystemUserText, readSignals } from '../core/lib/signals.mjs'
import { buildProfile } from '../core/lib/profile.mjs'
import { currentStrategy, strategyText } from '../core/lib/strategy.mjs'
import { bootstrapPreferences, readPreferences, writePreferences, syncFromCorrections, syncFromUserText } from '../core/lib/preferences.mjs'
import { recordStrategyHit, evaluateEffects } from '../core/lib/effects.mjs'
import { readCorrections } from '../core/lib/profile.mjs'
import { onTraceEvent } from '../core/lib/trace.mjs'
import { markBoot, markClean, crashRecover, readPendingRestart } from '../core/lib/snapshots.mjs'
import { verifyPendingRestart } from '../core/lib/repair.mjs'
import { openRequests } from '../core/lib/hypothesize.mjs'
import { syncHabits, activeHabits } from '../core/lib/habits.mjs'
import { evaluateDue } from '../core/lib/evaluate.mjs'
import { tickObservations } from '../core/lib/observe.mjs'
import { incidentText } from '../core/lib/incident.mjs'
import { tasksText, enqueueReload, claimInbox, releaseSession, latestTasks } from '../core/lib/tasks.mjs'

export const name = 'dsh-self-iteration'
export const inject = ['systemPrompt']

const HERE = dirname(fileURLToPath(import.meta.url))
const SECTION = 'self-iteration'
const SELF_HEAL = join(HERE, '..', 'core', 'lib', 'self-heal.mjs')
const INSPECT = join(HERE, '..', 'core', 'lib', 'inspect.mjs')
const EXTERNAL = join(HERE, '..', 'core', 'lib', 'external.mjs')
const CI_WATCH = join(HERE, '..', 'core', 'lib', 'ci-watch.mjs')
const WEEKLY_REVIEW = join(HERE, '..', 'core', 'lib', 'weekly-review.mjs')

/**
 * 宿主进程的 process.execPath 是 Electron 可执行文件（DeepSeek Harness.exe），不是 node。
 * ELECTRON_RUN_AS_NODE 只在 DSH 给工具子进程的环境里出现，User/Machine 级都没设；宿主自身环境
 * 不一定带它，于是 spawn(process.execPath, [脚本]) 起来的是 GUI 实例：stdout 空、非 node 模式。
 * 2026-12-31 实测：清空该变量后 exe 跑 closeout.mjs 只吐 Chromium GPU/cache 错误、stdout 空；
 * 带 1 时同一命令 exit 0、输出完整 JSON。所有子进程一律显式以 node 模式运行，不靠继承。
 */
export const CHILD_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

// 待办层归属：最近活跃会话。巡检子进程 spawn 时把它带下去，新任务直接落进该会话的层，
// 不再走「全局池 + 谁抢到谁做」，从结构上避免串位。
let lastActiveSessionId = null
const knownSessions = new Set()
function childEnvFor(target = lastActiveSessionId) {
  return target ? { ...CHILD_ENV, DSH_SELF_ITERATION_ASSIGNEE: String(target) } : CHILD_ENV
}

/**
 * 回收死会话名下的待办：任务归属的会话已不在本进程已知集合里（关闭/交接未上报），
 * 就退回无主池，交给当前活跃会话在下一轮认领。宿主刚启动、还没见过任何会话时不判定，避免误杀。
 */
function releaseStale() {
  try {
    if (!knownSessions.size) return 0
    const dead = new Set()
    for (const t of latestTasks()) {
      if ((t.status === 'pending' || t.status === 'running') && t.assignee && !knownSessions.has(t.assignee)) dead.add(t.assignee)
    }
    let n = 0
    for (const s of dead) n += releaseSession(s)
    return n
  } catch { return 0 }
}

/**
 * 解析收尾子进程输出：区分四种结局，别把「被打断」写进失败。
 * - ok：机检通过
 * - failed：机检真红（输出完整可解析、ok=false）
 * - interrupted：收尾子进程被宿主退出/重启打断，stdout 不完整。这类记录原样记 failed 会污染
 *   失败率并触发「收尾未通过」告警；2026-12-31 在重启窗口附近观察到 4 条这种误记（假设 hyp-62325ac166）。
 * - parse-error：进程正常退出（code 0）却拿不到 JSON，属真异常，仍记失败。
 */
export function parseCloseoutResult(out, meta = {}) {
  const text = String(out ?? '')
  try {
    const r = JSON.parse(text.slice(text.indexOf('{')))
    const failed = !r.ok
    return {
      outcome: failed ? 'failed' : 'ok',
      failed,
      proactiveExit: r.proactiveExit ?? (failed ? 2 : 0),
      correctionsOpen: r.correctionsOpen ?? 0,
      severity: r.severity ?? null,
      tail: (r.issues ?? []).join('；').slice(-1500),
    }
  } catch (err) {
    const normalExit = meta.code === 0
    return {
      outcome: normalExit ? 'parse-error' : 'interrupted',
      failed: normalExit,
      proactiveExit: normalExit ? 2 : 0,
      correctionsOpen: 0,
      severity: null,
      tail: (normalExit
        ? '收尾检查器输出不可解析（进程正常退出却无 JSON，属真异常）：'
        : '收尾被打断：子进程在宿主退出/重启时终止，stdout 不完整（非机检红）：')
        + String(err?.message ?? err).slice(0, 160)
        + `（code=${meta.code ?? 'null'} signal=${meta.signal ?? 'null'}）`,
    }
  }
}

let cfg = {}
// 学习闭环的会话级内存：最近一次用户输入、上轮策略命中情况。
// 用于把「画像 → 本轮策略」接到注入里；拿不到输入时退化为纯画像规则。
const learnState = { lastUserText: '', lastTier: '', strategyHits: 0, strategyTurns: 0 }
// profile 重建节流：每 5 轮或间隔 10 分钟重建一次，避免每轮扫 300 条信号。
const profileCache = { at: 0, turns: 0 }
// 本进程加载代码的指纹（启动时算一次）；与磁盘当前指纹不一致 = 宿主没重载代码。
// 只比宿主模块图：子进程模块（ci-watch/anomaly/inspect）改了不需要宿主重载。
const LOADED_FINGERPRINT = hostCoreFingerprint()
const dataDir = () =>
  cfg.dataDir || process.env.DSH_SELF_ITERATION_DATA_DIR || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

function readLast(file) {
  try {
    const rows = readFileSync(file, 'utf8').trim().split('\n')
    const last = rows[rows.length - 1]
    return last ? JSON.parse(last) : null
  } catch { return null }
}

// 从事件对象里尽力抽取纯文本（不同 DSH 版本消息结构不同，抽不到就返回空串）。
function extractText(node, depth = 0) {
  if (depth > 4 || node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map((x) => extractText(x, depth + 1)).join(' ')
  if (typeof node === 'object') {
    if (typeof node.text === 'string') return node.text
    if (node.content !== undefined) return extractText(node.content, depth + 1)
    if (node.message !== undefined) return extractText(node.message, depth + 1)
  }
  return ''
}

function countOpen(ledger) {
  try {
    return readFileSync(ledger, 'utf8').split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter((r) => r && r.status !== 'closed').length
  } catch { return 0 }
}

// section 的 text 回调每步都会求值，加 5 秒缓存；force 供测试使用。
// 缓存必须按会话分桶：单槽缓存会把 A 会话算出的注入文本原样返回给 B 会话（任务混杂的第二条通路）。
let cache = { at: 0, text: '', sessionId: null, pid: null }
export function statusText(force = false, sessionId = null, pid = null) {
  const now = Date.now()
  if (!force && now - cache.at < 5000 && cache.sessionId === sessionId && cache.pid === pid) return cache.text
  const dir = dataDir()
  const closeout = readLast(join(dir, 'closeout.jsonl'))
  const open = countOpen(join(dir, 'corrections.jsonl'))
  const parts = []
  if (open > 0) parts.push(`有 ${open} 条用户纠正未闭环（用 session-correction-check --status 查看）`)
  if (closeout?.failed) {
    // 文案与判据分离：blocking>0 才是「机检未通过」；ok=false 但 blocking=0（词面自检）不再冒充机检失败。
    const blocking = Number(closeout?.severity?.blocking ?? 0)
    parts.push(blocking > 0
      ? `上一轮收尾机检未通过（blocking ${blocking}，exit ${closeout.proactiveExit}）`
      : `上一轮收尾词面自检未通过（机检 blocking 0）`)
  }
  // 指纹：用本进程启动时算的 LOADED_FINGERPRINT 与磁盘当前全模块指纹比，不依赖可能迟到的 closeout 记录。
  const diskFingerprint = hostCoreFingerprint()
  if (LOADED_FINGERPRINT !== diskFingerprint) {
    // v4.2：插件代码已实测可热重载，这条不再叫人重启；由 tasks 队列自动执行重载。
    // 顺手把重载任务入队（幂等），保证注入里的「已入队列」不是空话。
    try { enqueueReload({ from: LOADED_FINGERPRINT, to: diskFingerprint }) } catch {}
    parts.push(`宿主未加载最新代码（内存 ${LOADED_FINGERPRINT} ≠ 磁盘 ${diskFingerprint}），已入执行队列，下一轮自动热重载`)
  }
  const sev = closeout?.severity
  // advisory 里含归属其他功能（记忆中枢/工作区/宿主）的越限，要看但不冒充自迭代未闭环。
  const sevText = sev && sev.advisory
    ? `另有 ${sev.advisory} 项归属其他功能的告警（非自迭代自身）`
    : ''
  // v4.1：巡检待生成假设的请求、待重启生效的补丁，都在注入里提示，避免后台发现的问题被静默堆积。
  try {
    const n = openRequests().length
    if (n > 0) parts.push(`有 ${n} 条巡检待生成假设（简报在 requests.jsonl，用 hypothesize.mjs 登记假设与检查）`)
  } catch {}
  try {
    const p = readPendingRestart()
    if (p) parts.push(`有补丁待重启生效（${p.patchId || p.file || ''}），重启后由启动自检确认`)
  } catch {}
  try {
    const rq = JSON.parse(readFileSync(join(dir, 'reload-request.json'), 'utf8'))
    if (rq && rq.at) parts.push(`有代码热重载待执行（${rq.from} → ${rq.to}）：plugin_manager set_plugin include:self-iteration enabled=false→true`)
  } catch {}
  if (sevText && !closeout?.failed) parts.push(sevText)
  // 自适应策略段：由画像 + 本轮用户输入推出，最多 2 条可行动规则（不注入画像原文）。
  let adaptive = ''
  try {
    const lastSig = readSignals(1).slice(-1)[0] ?? null
    const strat = currentStrategy(learnState.lastUserText, { context: { repeat: !!lastSig?.repeatRequest, toolFail: (lastSig?.toolFailures ?? 0) >= 2, openCorr: open > 0 } })
    adaptive = strategyText(strat, { habits: activeHabits() })
    if (strat) learnState.lastTier = strat.tier
  } catch {}
  try {
    const inc = incidentText()
    if (inc) parts.push(`未闭环事故：${inc}`)
  } catch {}
  // 系统定义常驻注入：定义只存在记忆正文时是「召回才生效」，日常对话会退回默认语义（系统=软件），
  // 已导致 2026-12-31 三次把助手排除在系统外。改为此处每轮固定注入。
  // 2027-01-01 补：用户是目标提供者、不在执行面；对象/目标不明须先确认。此前缺这一句，
  // 注入只剩「一切自修、不问用户」，被推成业务对象也不问（seq=848/882）。
  // 单一来源：边界正文见 docs/self-iteration-goal-definition-2026-12-30.md「不可验收项的可判定化」节。
  const SYSTEM_DEFINITION = '【系统定义】系统＝DSH 宿主与运行时＋自迭代插件＋助手自身（含本会话的你）＋外部约束；助手的行为属系统内部执行面，按问题修自身即系统自修，不算依赖人。用户是目标提供者、不在执行面，任务目标或交付物位置或对象身份不明确时必须先向用户确认，这属目标提供者介入，不违反零干涉。自身问题必须自修（检测盲区、检查项缺失、代码/副本不一致、自身台账损坏），修复不得以用户提供内容为前提；只有需用户提供「实物」的外部问题才允许等。【全权边界】自迭代由助手全权负责，不再逐项征求用户决定：自身代码、门限以外的机制改动、其它插件功能修复、自身版本号与 tag/push/GitHub release、记忆与笔记的过时内容改正，一律直接执行后报告结果；只有对外发布（npm 上架等）、用户的个人原文件、凭据与 auth／账号级操作、不可逆外部动作才需确认。这条常驻在于本定义，不寄存在记忆条目，因此不受记忆容量治理影响。'
  // 一致性断言：注入必须含「目标提供者」边界。删掉这句会让日常语义退回「一切自修不问用户」，
  // 2027-01-01 已因缺此边界连续误判对象（seq=848/882）。改动本字符串时不得删掉该关键词。
  if (!SYSTEM_DEFINITION.includes('目标提供者')) {
    console.warn('[self-iteration] 系统定义注入缺少「目标提供者」边界，已退回只自修不问的语义，见 docs/self-iteration-goal-definition-2026-12-30.md')
  }
  const text = [SYSTEM_DEFINITION, parts.length ? `【自迭代】${parts.join('；')}。闭环前不要声称本轮已完成。` : '', adaptive, tasksText({ sessionId, pid })]
    .filter(Boolean).join('')
  cache = { at: now, text, sessionId, pid }
  return text
}

export function apply(ctx, config = {}) {
  cfg = config || {}
  const dir = dataDir()
  try { mkdirSync(dir, { recursive: true }) } catch {}
  // 热重载探针：每次 apply 写一行标记，用来判定 set_plugin 关开是否重新 import 了新模块代码。
  try {
    writeFileSync(join(dir, 'apply-marker.json'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version: 'v4.2', fingerprint: hostCoreFingerprint(), loaded: LOADED_FINGERPRINT }), 'utf8')
  } catch {}
  // apply 即代表已加载当前磁盘代码：清掉巡检留下的热重载请求，避免注入长期挂着旧提示。
  try { rmSync(join(dir, 'reload-request.json'), { force: true }) } catch {}
  try { bootstrapPreferences() } catch {}

  // v4.1 启动自检：上次进程崩溃且留有未生效补丁 → 自动回滚；正常待重启补丁 → 校验后确认或回滚。
  try { crashRecover() } catch {}
  try { verifyPendingRestart() } catch {}
  markBoot()

  // v4.1 后台巡检：空闲定时（默认 60 分钟），子进程执行不阻塞事件循环；unref 避免阻止进程退出。
  let inspectTimer = null
  if (cfg.inspect !== false) {
    // 间隔恢复默认 60 分钟（v4.2 曾改 10 分钟，用户要求回退）；要更短走 cfg.inspectIntervalMs，不改代码。
    const ms = Math.max(60000, Number(cfg.inspectIntervalMs ?? 60 * 60000))
    inspectTimer = setInterval(() => {
  try {
    const child = spawn(process.execPath, [INSPECT], { cwd: cfg.workspaceDir || WORKSPACE, stdio: 'ignore', env: childEnvFor() })
    child.on('error', () => {})
  } catch {}
    }, ms)
    try { inspectTimer.unref?.() } catch {}
  }

  // G6 外部事实：只读监控（默认 6 小时，默认无配置不联网），子进程执行。
  let externalTimer = null
  if (cfg.external !== false) {
    const ms = Math.max(60000, Number(cfg.externalIntervalMs ?? 6 * 60 * 60000))
    externalTimer = setInterval(() => {
      try {
        const child = spawn(process.execPath, [EXTERNAL], { cwd: cfg.workspaceDir || WORKSPACE, stdio: 'ignore', env: childEnvFor() })
        child.on('error', () => {})
      } catch {}
    }, ms)
    try { externalTimer.unref?.() } catch {}
  }

  // CI 观察：每 1 小时查一次远端 check-runs（匿名 API；只写状态，不当场修）。
  let ciTimer = null
  if (cfg.ciWatch !== false) {
    const ms = Math.max(600000, Number(cfg.ciWatchIntervalMs ?? 60 * 60000))
    ciTimer = setInterval(() => {
      try {
        const child = spawn(process.execPath, [CI_WATCH], { cwd: cfg.workspaceDir || WORKSPACE, stdio: 'ignore', env: childEnvFor() })
        child.on('error', () => {})
      } catch {}
    }, ms)
    try { ciTimer.unref?.() } catch {}
  }

  // 周复核：三条达成判据 + 退役建议（默认 7 天一次，子进程）。
  let weeklyTimer = null
  if (cfg.weeklyReview !== false) {
    const ms = Math.max(3600000, Number(cfg.weeklyIntervalMs ?? 7 * 24 * 3600000))
    weeklyTimer = setInterval(() => {
      try {
        const child = spawn(process.execPath, [WEEKLY_REVIEW], { cwd: cfg.workspaceDir || WORKSPACE, stdio: 'ignore', env: childEnvFor() })
        child.on('error', () => {})
      } catch {}
    }, ms)
    try { weeklyTimer.unref?.() } catch {}
  }

  if (typeof ctx?.systemPrompt?.section === 'function') {
    // 注入按会话隔离（memory-hub 同款写法 text: (context) => ...）：用 context.agent.session.id
    // 只把本会话相关的待办带进来，避免自迭代巡检的待办插进用户正在处理的无关会话。
    ctx.systemPrompt.section({
      name: SECTION,
      order: 5000,
      // 传 pid：自动交接会在同一进程开新会话，靠 pid 把「租约内交接」的隐藏窗口压到 30 秒。
      text: (context) => statusText(false, context?.agent?.session?.id ?? null, process.pid),
    })
  }

  if (typeof ctx?.on !== 'function') return
  try {
    ctx.on('dispose', () => {
      try { if (inspectTimer) clearInterval(inspectTimer); if (externalTimer) clearInterval(externalTimer); if (ciTimer) clearInterval(ciTimer); if (weeklyTimer) clearInterval(weeklyTimer) } catch {}
      markClean()
    })
  } catch {}

  ctx.on('session/event', (session, event) => {
    // 待办层归属：记录活跃会话（新任务按它分配），并维护已知会话集合（用于回收死会话名下的任务）。
    try {
      if (session?.id) {
        lastActiveSessionId = session.id
        knownSessions.add(session.id)
      }
    } catch {}
    // v4.1 轨迹级观测（工具序列/耗时/重试/失败）：供诊断与假设生成引用，不写 signals。
    try { onTraceEvent(session, event) } catch {}
    // 信号采集：每轮的类型/工具/追问/体量，全部落 signals.jsonl（学习习惯的唯一原料）。
    try {
      let text = ''
      let toolName = ''
      let chars = 0
      let failed = false
      let skip = false
      if (event?.type === 'user/message') {
        // 只有 source.kind === 'user' 是真实用户输入；time-context、skill-catalog、dsh-recall-check
        // 等系统注入也走 user/message，不过滤会把它们算进用户字数并污染任务分类。
        if (event.data?.source?.kind !== 'user') skip = true
        else {
          text = extractText(event.data?.message ?? event.data?.content ?? event.data ?? '')
          // 交接单/自动交接/记忆自检虽然 source.kind=user，但属于系统生成文本，同样不计入用户信号。
          if (!text || isSystemUserText(text)) skip = true
          if (!skip) {
            learnState.lastUserText = text
            try { syncFromUserText(text, { sessionId: session?.id, seq: event?.seq }) } catch {}
          }
        }
      } else if (event?.type === 'assistant/message') {
        chars = extractText(event.data?.message ?? event.data ?? '').length
      } else if (event?.type === 'tool/call') {
        toolName = event.data?.name ?? ''
      } else if (event?.type === 'tool/result') {
        // 真实失败标记在 tool/result 的 data.error；tool/call 没有 failed 字段。
        failed = event.data?.error !== undefined
      }
      if (!skip) recordEvent(session, event, { text, toolName, chars, failed, reason: event?.data?.reason })
    } catch {}
    if (!event || event.type !== 'turn/end') return
    // 待办层：会话在结束自己这一轮（用户任务做完）时认领无主任务，
    // 而不是在任务中途把别人的待办塞进来——这就是「每个会话只认领属于自己的任务」。
    try {
      if (session?.id) {
        const rec = releaseStale() // 先把死会话名下的任务退回无主池
        // 无主池现况（认领前的快照）：写日志用，别让读数依赖巧合。
        const pool = latestTasks().filter((t) => !t.assignee && (t.status === 'pending' || t.status === 'running')).length
        const claimedIds = claimInbox({ sessionId: session.id, pid: process.pid, limit: 1 })
        // 无论认领到没有都写一行（2027-01-02 修复）：条件是 `claimedIds.length || rec` 时，
        // 池空 → 不写 → watchdog 里只有 boot 行，无法区分「调用过、返回 []」与「压根没调用」。
        appendFileSync(join(dir, 'watchdog.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'assign', sessionId: session.id, claimed: claimedIds, released: rec, pool }) + '\n', 'utf8')
      }
    } catch (err) {
      // 静默 catch {} 同样吞掉「认领抛错」这一类真相：异常也必须留痕，否则坏代码表现为「安静地没认领」。
      try { appendFileSync(join(dir, 'watchdog.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'assign-error', sessionId: session?.id ?? null, error: String((err && err.message) || err).slice(0, 200) }) + '\n', 'utf8') } catch {}
    }
    const cwd = cfg.workspaceDir || process.env.DSH_SELF_ITERATION_WORKSPACE || WORKSPACE
    // 效果层：记录本轮命中的策略规则，供后续 1–3 轮同类纠正是否下降的统计使用。
    try {
      const lastSig = readSignals(1).slice(-1)[0] ?? null
      const strat = currentStrategy(learnState.lastUserText, { context: { repeat: !!lastSig?.repeatRequest, toolFail: (lastSig?.toolFailures ?? 0) >= 2, openCorr: false } })
      recordStrategyHit({ at: new Date().toISOString(), atMs: Date.now(), sessionId: session?.id, rules: strat.ruleIds ?? [], instruction: strat.instruction ?? 'unknown', task: strat.task ?? 'unknown' })
    } catch {}

    // 收尾检查必须跑在**独立子进程**里：closeout 内部用 spawnSync/execFileSync 同步读盘与起子进程，
    // 若在宿主事件循环内调用（即使是 async 包装），仍会同步阻塞主线程十几秒——用户表现为
    // 「正文已输出但仍在转圈、紧接着发消息有滞后」。这里用异步 spawn，宿主只等退出事件。
    const child = spawn(process.execPath, [CLOSEOUT, '--json', '--workspace', cwd], {
      cwd,
      // stderr 必须收：收尾子进程若崩溃（未捕获异常），stdout 为空、exit 1，丢掉 stderr 就只剩
      // 「输出不可解析」这句废话，根因无从查起（2026-12-31 多次误判为「被打断」后改）。
      stdio: ['ignore', 'pipe', 'pipe'],
      // electron 宿主必须显式以 node 模式起子进程，否则起来的是 GUI 实例（stdout 空）。
      env: childEnvFor(),
    })
    let out = ''
    let errOut = ''
    child.stdout?.on('data', (d) => { out = (out + d.toString()).slice(-16000) })
    child.stderr?.on('data', (d) => { errOut = (errOut + d.toString()).slice(-4000) })
    child.on('error', () => {})
    child.on('close', (code, signal) => {
      // 学习闭环：每 5 轮重建一次习惯画像（节流，避免每轮扫全部信号）
      try {
        profileCache.turns += 1
        if (profileCache.turns >= 5 || Date.now() - profileCache.at > 600000) {
          buildProfile()
          // v4.1 F/G：习惯提取与前瞻评估到期结算，随画像节流一起跑，省读盘。
          // 2027-01-01：追问/重复/换话题不再是习惯来源——只有本身就是明确否定指令的文本才收录。
          // 一次提问或抱怨不是一条偏好；extractHabits 内统一把关，隐式路径同样只收指令句。
          try {
            const implicit = (lastSig && (lastSig.repeatRequest || lastSig.followUp || lastSig.switchTopic) && learnState.lastUserText)
              ? [learnState.lastUserText] : []
            syncHabits({ texts: learnState.lastUserText ? [learnState.lastUserText] : [], implicitTexts: implicit })
          } catch {}
          try { evaluateDue() } catch {}
          try { tickObservations() } catch {}
          profileCache.turns = 0
          profileCache.at = Date.now()
        }
      } catch {}
      const res = parseCloseoutResult(out, { code, signal })
      // 非 ok 的收尾留证：stdout/stderr 尾部落盘，避免「不可解析」变成无法追查的死角。
      if (res.outcome !== 'ok') {
        try {
          appendFileSync(join(dir, 'closeout-error.log'), JSON.stringify({
            at: Date.now(), outcome: res.outcome, exitCode: code ?? null, signal: signal ?? null,
            stdoutTail: out.slice(-400), stderrTail: errOut.slice(-1200),
          }) + '\n')
        } catch {}
      }
      const correctionsOpen = res.correctionsOpen
      let corr = { added: 0, open: correctionsOpen }
      try { corr = record({ ledger: join(dir, 'corrections.jsonl'), sessionId: session?.id }) } catch {}
      // 新纠正同步进偏好记忆层；再评估规则效果（命中后同类纠正是否下降，无改善则停用）。
      try {
        if (corr.added > 0) writePreferences(syncFromCorrections(readPreferences(), readCorrections()))
      } catch {}
      const rec = {
        at: Date.now(),
        cwd,
        outcome: res.outcome,
        exitCode: code ?? null,
        signal: signal ?? null,
        proactiveExit: res.proactiveExit,
        failed: res.failed,
        correctionsAdded: corr.added,
        correctionsOpen: corr.open,
        severity: res.severity,
        coreFingerprint: LOADED_FINGERPRINT,
        tail: (res.tail + (errOut ? '；stderr=' + errOut.replace(/\s+/g, ' ').slice(-200) : '')).slice(-1800),
      }
      try { appendFileSync(join(dir, 'closeout.jsonl'), JSON.stringify(rec) + '\n') } catch {}
      // 记录先写；效果评估与自愈放在记录之后，自愈用独立子进程跑，不阻塞宿主事件循环。
      try { evaluateEffects() } catch {}
      try { spawn(process.execPath, [SELF_HEAL, '--json'], { cwd, stdio: 'ignore', env: childEnvFor() }).on('error', () => {}) } catch {}
      cache.at = 0 // 让下一轮注入立即反映新状态
      if (rec.failed || rec.correctionsOpen > 0) {
        try {
          console.warn(`[self-iteration] 收尾未通过：机检 exit=${rec.proactiveExit}，未闭环纠错 ${rec.correctionsOpen} 条（见 ${join(dir, 'closeout.jsonl')}）`)
        } catch {}
      }
    })
  })
}
