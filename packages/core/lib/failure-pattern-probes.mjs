#!/usr/bin/env node
// 失败模式分类学可执行清单（S-022）：七类失败模式，每类一个通用探测器。
// 探测器回答的是「这类失败在当前状态下是否已发生 / 是否在逼近」，而不是复述某个历史实例（S-016 那句）。
// 用法：
//   node tools/failure-pattern-probes.mjs            # 人类可读清单
//   node tools/failure-pattern-probes.mjs --json     # 供自检/门禁读取
//   node tools/failure-pattern-probes.mjs --only zero-margin,drift-single-source
// 只读；不写用户数据，不改配置。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { LIMITS, LIMIT_KIND, ZERO_MARGIN_RATIO } from './domains/hub/hub-limits.mjs'
import { AUDIT, CORE_LIB, HANDOFF_SRC, HUB_BASELINE_SRC, MEMDIR, TOOLS_DIR, WORKSPACE, collectLogs, liveInjection, readJsonl, realInjection, runLint, runTriage } from './domains/hub/hub-metrics.mjs'
import { inputSpace } from './domains/dsh/schedule-space.mjs'

const HOME = homedir()
const STORAGES = join(HOME, '.dsh', 'storages')
const SCHED = join(STORAGES, 'schedule.json')
const SESSIONS = join(HOME, '.dsh', 'sessions')
const BASELINE_DIR = join(WORKSPACE, 'logs', 'baseline')
// 发布门实现归记忆中枢（2027-01-02）：静态检查读对方文件，不读自迭代自己的副本。
const GATE_SCRIPT = HUB_BASELINE_SRC || ''
const MATRIX_SCRIPT = join(CORE_LIB, 'invariant-matrix.mjs')

// ---------- 公共读数 ----------
function safeRead(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}
function listTools() {
  return readdirSync(TOOLS_DIR).filter((f) => f.endsWith('.mjs'))
}
function readScheduleEntries() {
  const body = JSON.parse(readFileSync(SCHED, 'utf8'))
  return Object.values(body.tables ?? {}).flatMap((t) => Object.values(t ?? {}))
    .map((e) => e?.record ?? e)
    .filter((x) => x && x.id)
}
function scheduleSessionSize(sid) {
  if (!sid) return null
  try {
    for (const bucket of readdirSync(SESSIONS)) {
      const p = join(SESSIONS, bucket, sid, 'session.v4.jsonl.zstd')
      if (existsSync(p)) return { bytes: statSync(p).size, bucket }
    }
  } catch { return null }
  return null
}
function handoffRatio() {
  const src = safeRead(HANDOFF_SRC)
  const hit = /handoffThresholdRatio:\s*([\d.]+)/.exec(src)
  return hit ? +hit[1] : null
}
function maxSessionBytes() {
  let max = 0
  try {
    for (const bucket of readdirSync(SESSIONS)) {
      for (const d of readdirSync(join(SESSIONS, bucket))) {
        const p = join(SESSIONS, bucket, d, 'session.v4.jsonl.zstd')
        if (existsSync(p)) max = Math.max(max, statSync(p).size)
      }
    }
  } catch {}
  return max
}

// ---------- 七类探测器 ----------
// 通用规则：任何上限资源必须留 ≥ ZERO_MARGIN_RATIO 的缓冲；上限 ≤2 的资源必須完全未用，等于上限即异常。
function probeZeroMargin(ctx = {}) {
  // ctx 用于合成回验（tools/probe-selftest.mjs）：只喂读数、不碰用户数据。
  // offline=true 表示「数据由调用方提供，缺就是缺」，禁止回退到真实采集——否则合成样本会触发大量 spawn（实测 26s/次）。
  const offline = ctx.offline === true
  // 合成样本未提供该维度数据时，判为「不适用」而不是「探测盲区」；盲区只针对生产模式的数据缺失。
  if (offline && ctx.measure === undefined) return { pass: true, detail: '不适用（合成样本未提供读数）' }
  const lint = ctx.lint ?? (offline ? {} : runLint())
  const audit = ctx.audit ?? (offline ? [] : readJsonl(AUDIT))
  const logs = ctx.logs ?? (offline ? {} : collectLogs())
  const triage = ctx.triage ?? (offline ? {} : runTriage())
  const live = ctx.live ?? (offline ? {} : liveInjection())
  // 注入条数只认真实装填算法（2027-01-02）：liveInjection 把全部 project 桶累加、单池顺序装填，
  // 实测读 182 而宿主真实注入 155（虚高 27 条）。realInjection 复现 renderMemoryIndexDetail 的
  // 净预算 + pinned 优先 + 60/40 两层配额，与审计日志的 injected 名单同口径。
  const real = ctx.real ?? (offline ? {} : realInjection({ cwd: ctx.cwd ?? WORKSPACE }))
  // 阈值敏感性：容许注入另一组上限（一半/两倍），验证余量判据随门限变化仍是单调的。
  const limits = ctx.limits ?? LIMITS
  const measured = ctx.measure ?? {
    // indexBytes 与 maxBytes 比，口径必须是「当前 cwd 真实注入涉及的索引全量」；
    // lint.indexBytes 把别的 workdir 的 project 桶也累加，多工作区下必然虚高。
    indexBytes: real.totalBytes ?? lint.indexBytes,
    // 注入条目一律取当前真实装填结果；liveInjection 是粗模拟（见上），审计快照是会话级定格值。
    injectedCount: real.injectedCount ?? live.injectedCount ?? audit.at(-1)?.injected?.length ?? null,
    warnings: lint.lintWarnings,
    highSimilar: lint.highSimilar,
    promptChars: logs.promptCharsLast20Median,
    unknown: triage.buckets?.unknown ?? 0,
  }
  // 未映射的绝对上限：机制新增了一个上限却没配读数，本身就是探测盲区，必须显式报错。
  const unmapped = Object.keys(limits).filter((k) => LIMIT_KIND[k] === 'absolute' && !(k in measured))
  const problems = []
  const rows = []
  for (const name of Object.keys(limits)) {
    if (LIMIT_KIND[name] !== 'absolute') continue
    if (!(name in measured)) { problems.push(name + '：新增上限未配读数（探测器盲区）'); continue }
    const limit = limits[name]
    const value = measured[name]
    if (value === null || !Number.isFinite(value)) { problems.push(name + '：读数缺失'); continue }
    const margin = limit - value
    const ok = limit <= 2 ? value < limit : margin > 0 && margin / limit >= ZERO_MARGIN_RATIO
    rows.push({ name, value, limit, margin, ok })
    if (!ok) problems.push(limit <= 2
      ? name + '：' + value + '/' + limit + ' 零余量（该类上限须为 0 才安全）'
      : name + '：' + value + '/' + limit + '，余量 ' + (margin / limit * 100).toFixed(1) + '% < ' + (ZERO_MARGIN_RATIO * 100) + '%')
  }
  return {
    pass: problems.length === 0 && unmapped.length === 0,
    detail: problems.length ? problems.join('；') : '所有绝对上限均有余量（≥15%，≤2 类全未用）',
    evidence: { rows, unmapped },
  }
}

// 通用规则：任何被反复使用的容器（会话/定时任务）都要算累计量 vs 阈值，不能只看「当前配置符合设计」。
function probeReuseAccumulation(ctx = {}) {
  const offline = ctx.offline === true
  if (offline && ctx.tasks === undefined) return { pass: true, detail: '不适用（合成样本未提供任务列表）' }
  const tasks = ctx.tasks ?? (offline ? [] : readScheduleEntries())
  const ratio = ctx.handoffRatio ?? (offline ? null : handoffRatio())
  const cap = ctx.capBytes ?? (ratio ? maxSessionBytes() / ratio : null)
  // ctx 注入统一用可序列化形式（sessionBytes 数字），便于锚集以 JSON 冻结。
  const sessionSize = ctx.sessionSize
    ?? (Number.isFinite(ctx.sessionBytes) ? () => ({ bytes: ctx.sessionBytes }) : (offline ? () => null : scheduleSessionSize))
  const problems = []
  const bound = new Map()
  for (const t of tasks) {
    const target = t.target ?? {}
    if (typeof target.sessionId === 'string' && target.sessionId) {
      bound.set(target.sessionId, [...(bound.get(target.sessionId) ?? []), t.record.title])
    }
    const kind = target.kind ?? 'none'
    const reusable = kind === 'session' || kind === 'this_session' || kind === 'new_once'
    if (!reusable) continue
    if (!target.sessionId) { problems.push(t.record.title + '：复用形态 ' + kind + ' 缺 sessionId，无法核算累积'); continue }
    const s = sessionSize(target.sessionId)
    if (!s) { problems.push(t.record.title + '：绑定会话不存在（' + target.sessionId + '）'); continue }
    if (cap) {
      const share = s.bytes / cap
      if (share >= 0.3) problems.push(t.record.title + '：复用会话已占上下文 ' + (share * 100).toFixed(1) + '%（≥30%），累积必然触发交接')
    }
  }
  for (const [sid, titles] of bound) {
    if (titles.length > 1) problems.push('会话 ' + sid + ' 被 ' + titles.length + ' 个任务共享（' + titles.join('、') + '），累积叠加')
  }
  return {
    pass: problems.length === 0,
    detail: problems.length ? problems.join('；')
      : '扫描 ' + tasks.length + ' 个定时任务，复用形态 ' + tasks.filter((t) => ['session', 'this_session', 'new_once'].includes(t.target?.kind)).length
        + ' 个，最大上下文占比 ' + (ratio && cap ? '均 <30%' : '无法核算（容器容量未知）'),
    evidence: { tasks: tasks.length, handoffRatio: ratio, derivedCapBytes: cap, bound: [...bound].map(([sid, titles]) => ({ sid, titles })) },
  }
}

// 通用规则：任何按「当前形态」判定的逻辑，其输入空间必须由机制源码生成，否则机制一变就漏。
function probeAssumptionInvalid(ctx = {}) {
  const offline = ctx.offline === true
  if (offline && ctx.space === undefined && ctx.matrixSrc === undefined) return { pass: true, detail: '不适用（合成样本未提供形态空间）' }
  const space = ctx.space ?? (offline
    ? { kinds: [], source: { error: 'offline 模式未提供形态空间', extracted: [] } }
    : inputSpace())
  const matrixSrc = ctx.matrixSrc ?? (offline ? '' : safeRead(MATRIX_SCRIPT))
  const problems = []
  const srcKinds = space.source.extracted ?? []
  if (!srcKinds.length) problems.push('无法从机制源码提取 target 形态（' + (space.source.error ?? '未知原因') + '），形态空间不可推导')
  if (!matrixSrc.includes('inputSpace(')) problems.push('矩阵脚本未从 schedule-space 生成输入空间，仍是手写枚举')
  if (/\['new',\s*'new_once'/.test(matrixSrc)) problems.push('矩阵脚本仍含手写形态数组，机制新增形态时不会自动覆盖')
  return {
    pass: problems.length === 0,
    detail: problems.length ? problems.join('；')
      : '形态空间由源码生成：' + space.kinds.join('/') + '（源码 ' + srcKinds.join('/') + ' + 工具层 ' + space.source.toolLayer.join('/') + '）',
    evidence: space.source,
  }
}

// 通用规则：同一门限只允许一处正文（hub-limits.mjs），其余脚本出现「阈值名 + 裸数字」比较即为漂移风险。
export const LIMIT_STEMS = {
  indexBytes: ['index', '字节', 'bytes'],
  indexBytesDelta: ['index', '字节', 'bytes'],
  rolling3BytesDelta: ['rolling', '滚动'],
  injectedCount: ['injected', '注入条目', '条目'],
  injectedCountDelta: ['injected', '注入条目', '条目'],
  warnings: ['warning', '警告'],
  highSimilar: ['similar', '相似'],
  promptChars: ['prompt', '提示词'],
  promptCharsRatio: ['prompt', '提示词'],
  unknown: ['unknown', '待判定'],
  maxTokensWritten: ['max-tokens', 'maxtokens', 'token'],
}

function probeDriftSingleSource(ctx = {}) {
  // 判据：比较运算符右侧出现「与某门限同值、且同一句在讲该门限语义」的裸数字，才视为门限外溢。
  // 只按数值相等会误报（1、4 等常数到处都是），所以每个门限配一个语义词根注册表；新增门限必须补词根，否则算探测盲区。
  // 先剥掉字符串字面量，避免「≤16384」这类文案误报；0 与指数写法（1e12）不算阈值。
  const limitValues = new Set(Object.values(LIMITS).filter((v) => Number.isFinite(v)))
  const re = /(<=|>=|<|>)\s*(\d+)(?![\w.])/g
  const problems = []
  const hits = []
  const offline = ctx.offline === true
  if (offline && ctx.tools === undefined) return { pass: true, detail: '不适用（合成样本未提供源码列表）' }
  const files = ctx.tools ?? (offline ? [] : listTools())
  const readTool = ctx.readTool
    ?? (ctx.toolSources ? ((f) => ctx.toolSources[f] ?? '') : (offline ? (() => '') : ((f) => safeRead(join(TOOLS_DIR, f)))))
  for (const file of files) {
    if (file === 'hub-limits.mjs') continue
    const src = readTool(file) ?? ''
    const lines = src.split(/\r?\n/)
    lines.forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return
      const code = line.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/`(?:[^`\\]|\\.)*`/g, '``')
      const lower = line.toLowerCase()
      for (const m of code.matchAll(re)) {
        if (m[2] === '0') continue
        if (!limitValues.has(+m[2])) continue
        const semantic = Object.keys(LIMITS).filter((k) => LIMITS[k] === +m[2] && LIMIT_STEMS[k]
          && LIMIT_STEMS[k].some((s) => lower.includes(s)))
        if (semantic.length === 0) continue
        hits.push({ file, line: i + 1, text: line.trim().slice(0, 120) })
      }
    })
  }
  if (hits.length) problems.push(hits.map((h) => h.file + ':' + h.line + ' ' + h.text).join('；'))
  return {
    pass: problems.length === 0,
    // 「新增门限未配词根」属于注册表盲区，由 registry-meta 统一裁决；这里只管命中，避免全局问题污染单样本判定。
    detail: problems.length ? '发现 ' + hits.length + ' 处与门限同值的裸数字比较：' + problems[0] : '所有脚本均经 hub-limits 单源取数，无裸数字比较',
    evidence: { hits },
  }
}

// 通用规则：任何 before/after 对比都要校验时序与来源指纹；机制源码里缺这三项即视为不可信对比。
// 快照对校验：同一版本若有多份快照，**按原有顺序**校验时序递增且阈值版本一致；单份快照不构成「对比」，跳过。
// 注意不能先排序再比——排序后必然递增，等于自证（S-028 由合成回验抓出）。有 mode 标注时按 before→after 比。
function compareBaselineSnapshots(groups, problems, pairs) {
  for (const { version, snaps } of groups) {
    if (!snaps || snaps.length < 2) continue
    const before = snaps.filter((s) => s.mode === 'before')
    const after = snaps.filter((s) => s.mode === 'after')
    const order = before.length > 0 && after.length > 0 ? [before.at(-1), after.at(-1)] : snaps
    let ok = true
    for (let i = 1; i < order.length; i += 1) {
      if (String(order[i - 1].capturedAt) > String(order[i].capturedAt)) ok = false
    }
    if (new Set(order.map((s) => s.thresholdsVersion)).size > 1) ok = false
    pairs.push({ version, count: order.length, ok })
    if (!ok) problems.push('版本 ' + version + ' 的快照对时序倒置或阈值版本不一致（按原顺序比较）')
  }
}

function probeTemporalInversion(ctx = {}) {
  const offline = ctx.offline === true
  if (offline && ctx.gateSrc === undefined) return { pass: true, detail: '不适用（合成样本未提供发布门源码）' }
  const src = ctx.gateSrc ?? (offline ? '' : safeRead(GATE_SCRIPT))
  const problems = []
  if (!/capturedAt/.test(src)) problems.push('发布门未记录 capturedAt，无法校验时序')
  if (!/capturedAt\s*<=?\s*(after|a)\.capturedAt/.test(src) && !/before\.capturedAt\s*<=?\s*after\.capturedAt/.test(src)) {
    problems.push('发布门未对 before/after 时序做比较，倒置快照可通过')
  }
  if (!/thresholdsVersion/.test(src)) problems.push('发布门未校验 thresholdsVersion，阈值变更可静默混入')
  if (!/sourceFingerprint/.test(src)) problems.push('发布门未记录来源指纹，基线可被篡改')
  const pairs = []
  if (ctx.baseline) compareBaselineSnapshots(ctx.baseline, problems, pairs)
  else if (!offline) try {
    const files = readdirSync(BASELINE_DIR).filter((f) => f.endsWith('.json'))
    const byVersion = new Map()
    for (const f of files) {
      const snap = JSON.parse(readFileSync(join(BASELINE_DIR, f), 'utf8'))
      // 只把真快照（有 capturedAt）归入快照组；changes 声明、正例模板等非快照 JSON 不得混进时序比较，
      // 否则同版本组里多出一份无时间戳的文件就会被误报成「时序倒置」。
      if (!snap || typeof snap.capturedAt !== 'string' || snap.version === undefined) continue
      const v = snap.version ?? '?'
      byVersion.set(v, [...(byVersion.get(v) ?? []), snap])
    }
    compareBaselineSnapshots([...byVersion].map(([version, snaps]) => ({ version, snaps })), problems, pairs)
  } catch (err) { problems.push('基线快照无法读取：' + String(err?.message ?? err).slice(0, 60)) }
  return {
    pass: problems.length === 0,
    detail: problems.length ? problems.join('；')
      : '发布门含时序/阈值版本/指纹三项校验；可比快照对 ' + pairs.length + ' 组均通过',
    evidence: { pairs },
  }
}

// 通用规则：任何 append 型文件都必须登记保留窗口与归档工具，未登记即视为无轮转增长。
export const APPEND_REGISTRY = [
  { file: AUDIT, label: '记忆审计日志（插件按轮 append）', tool: 'tools/archive-audit.mjs', keepDays: 7 },
  { file: join(MEMDIR, '_user', 'auto-write-debug.log'), label: '自动写入诊断日志（插件按轮 append）', tool: 'tools/archive-audit.mjs', args: '--file', keepDays: 14 },
]
const APPEND_SIZE_FLOOR = 64 * 1024
const APPEND_LINE_FLOOR = 2000
// 活动窗口：7 天内被改写过才算「还在 append」。历史构建日志、一次性验证日志是静态过程产物，不会持续增长。
const APPEND_ACTIVE_MS = 7 * 86400000

// 候选扫描与判据分离：扫描结果可以注入（探针合成回验时不必真去读盘）。
export function scanAppendCandidates() {
  const candidates = []
  const consider = (file) => {
    try {
      if (!existsSync(file)) return
      const st = statSync(file)
      if (!st.isFile()) return
      if (Date.now() - st.mtimeMs > APPEND_ACTIVE_MS) return
      const size = st.size
      let lines = null
      if (size < APPEND_SIZE_FLOOR * 4) lines = safeRead(file).split(/\r?\n/).filter(Boolean).length
      candidates.push({ file, size, lines })
    } catch {}
  }
  consider(AUDIT)
  consider(join(MEMDIR, '_user', 'auto-write-debug.log'))
  // 只扫「运行期数据目录」：记忆中枢与探针临时输出。logs 下的过程日志是项目档案，不属于运行期 append 文件。
  const walk = (dir, depth) => {
    if (depth < 0) return
    let list = []
    try { list = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== 'archive') walk(p, depth - 1); continue }
      if (/\.log$/.test(e.name) || /\.jsonl$/.test(e.name)) consider(p)
    }
  }
  walk(MEMDIR, 1)
  walk(join(WORKSPACE, 'logs', 'probe'), 0)
  return candidates
}

function probeUnboundedAppend(ctx = {}) {
  const offline = ctx.offline === true
  if (offline && ctx.candidates === undefined) return { pass: true, detail: '不适用（合成样本未提供候选文件列表）' }
  const registryEntries = ctx.registry ?? APPEND_REGISTRY
  const registered = new Map(registryEntries.map((r) => [resolve(r.file), r]))
  const problems = []
  const candidates = ctx.candidates ?? (offline ? [] : scanAppendCandidates())
  const toolExists = typeof ctx.toolExists === 'function'
    ? ctx.toolExists
    : (typeof ctx.toolExists === 'boolean' ? () => ctx.toolExists : (p) => existsSync(p))
  for (const c of candidates) {
    const reg = registered.get(resolve(c.file))
    const big = c.size >= APPEND_SIZE_FLOOR || (c.lines !== null && c.lines >= APPEND_LINE_FLOOR)
    if (!reg) {
      if (big) problems.push(basename(c.file) + '（' + Math.round(c.size / 1024) + ' KB）为 append 型文件但未登记保留窗口与归档工具')
      continue
    }
    const toolPath = join(WORKSPACE, reg.tool)
    if (!toolExists(toolPath)) problems.push(reg.label + '：登记的归档工具不存在（' + reg.tool + '）')
    if (!Number.isFinite(reg.keepDays) || reg.keepDays <= 0) problems.push(reg.label + '：保留窗口无效')
  }
  return {
    pass: problems.length === 0,
    detail: problems.length ? problems.join('；')
      : 'append 型文件 ' + candidates.length + ' 个，均已登记保留窗口与归档工具（' + registryEntries.map((r) => basename(r.file) + ' ' + r.keepDays + ' 天').join('、') + '）',
    evidence: { candidates: candidates.map((c) => ({ file: c.file, kb: Math.round(c.size / 1024) })), registry: registryEntries.map((r) => r.label) },
  }
}

// 通用规则：例外必须显式声明。硬编码的「已知/豁免/忽略」名单就是隐性豁免，必须来自台账或注册表。
const SELF_SCAN_EXEMPT = {
  'failure-pattern-probes.mjs': '本文件定义规则与显式注册表',
  'invariant-coverage.mjs': 'TOUCH/覆盖注册表本身即显式声明',
}
export function readToolSources() {
  return listTools().map((file) => ({ file, src: safeRead(join(TOOLS_DIR, file)) }))
}

function probeImplicitExemption(ctx = {}) {
  const problems = []
  const hits = []
  const hardNames = [
    /\bconst\s+[A-Za-z_$]*(known|KNOWN)[A-Za-z_$]*\s*=\s*\[/,
    /\bconst\s+[A-Za-z_$]*(EXEMPT|ALLOW|WHITELIST|WHITE_LIST|IGNORE|SKIP)[A-Za-z_$]*\s*=\s*\[/,
  ]
  const offline = ctx.offline === true
  if (offline && ctx.sources === undefined) return { pass: true, detail: '不适用（合成样本未提供源码样本）' }
  const sources = ctx.sources ?? (offline ? [] : readToolSources())
  for (const s of sources) {
    const file = s.file
    const src = s.src ?? ''
    if (SELF_SCAN_EXEMPT[file]) continue
    // 只审门禁类脚本（含 check 记账的）；普通工具里的输入过滤（如解析失败跳过）不属门禁豁免。
    if (!src.includes('check(')) continue
    const lines = src.split(/\r?\n/)
    lines.forEach((line, i) => {
      if (line.trimStart().startsWith('//')) return
      for (const re of hardNames) {
        if (re.test(line)) hits.push({ file, line: i + 1, kind: '硬编码豁免名单', text: line.trim().slice(0, 100) })
      }
      if (/豁免|不适用|跳过/.test(line) && !/check\(|EXEMPT|台账|登记|warns\.push/.test(line)) {
        const ctx = lines.slice(Math.max(0, i - 3), i + 4).join('\n')
        if (!/check\(|EXEMPT|warns\.push/.test(ctx)) hits.push({ file, line: i + 1, kind: '未记账的跳过', text: line.trim().slice(0, 100) })
      }
    })
  }
  if (hits.length) problems.push(hits.map((h) => h.file + ':' + h.line + ' ' + h.kind + ' ' + h.text).join('；'))
  return {
    pass: problems.length === 0,
    detail: problems.length ? '发现 ' + hits.length + ' 处隐性豁免：' + problems[0] : '未发现硬编码豁免名单或未记账的跳过分支',
    evidence: { hits, selfScanExempt: Object.keys(SELF_SCAN_EXEMPT) },
  }
}

// ---------- 清单 ----------
// 凭据/资源消失：曾被使用过的凭据（~/.ssh、~/.oci）与本地资源消失后必须被巡检发现。
// 来自 2026-12-31 事故：凭据随用户目录被误删，当时没有任何检查覆盖，只能等人报障。

function probeCredentialResourceLoss(ctx = {}) {
  // 纯函数约定：只依据传入 ctx 判定，**不读实时环境**。
  // 原因（2026-12-31 实测）：anchorAudit 会用锚样本 ctx 跑全部判据，若这里读真实环境
  // （当时凭据确实缺失），会把锚集所有「应绿」样本误判成红，导致 anchorAudit blocking。
  // 实时发现职责由 closeout 的 user-credentials-missing 与 resource-vanished 候选承担。
  if (ctx.credentials) {
    const c = ctx.credentials
    const missing = []
    if (c.hadUse && !c.ssh) missing.push('~/.ssh')
    if (c.hadUse && !c.oci) missing.push('~/.oci')
    if (missing.length) return { pass: false, detail: '曾用过的凭据消失：' + missing.join('、'), evidence: JSON.stringify({ missing }) }
    return { pass: true, detail: '凭据完整或从未使用过' }
  }
  if (Array.isArray(ctx.vanished)) {
    const self = ctx.vanished.filter((v) => v && v.cls === 'self')
    if (self.length) return { pass: false, detail: '用过的资源消失：' + self.map((v) => v.path).join('、').slice(0, 150) }
    return { pass: true, detail: '基线资源完整' }
  }
  // 无样本：视为不适用（判据体系要求纯函数，环境扫描由调用方显式提供 ctx）
  return { pass: true, detail: '未提供凭据/资源样本，跳过（实时发现走 closeout 检查）' }
}
export const PATTERNS = [
  { id: 'zero-margin', name: '零余量', invariant: '任何上限资源必须留 ≥15% 缓冲；上限≤2 的资源必须完全未用', run: probeZeroMargin },
  { id: 'reuse-accumulation', name: '复用累积', invariant: '任何被反复使用的容器都要算累计量 vs 阈值，不能只看配置符合设计', run: probeReuseAccumulation },
  { id: 'assumption-invalid', name: '假设失效', invariant: '任何按当前形态判定的逻辑，输入空间必须由机制源码生成', run: probeAssumptionInvalid },
  { id: 'drift-single-source', name: '口径漂移', invariant: '同一门限只允许一处正文，其余脚本必须单源取数', run: probeDriftSingleSource },
  { id: 'temporal-inversion', name: '时序倒置', invariant: '任何 before/after 对比都要校验时序、阈值版本与来源指纹', run: probeTemporalInversion },
  { id: 'unbounded-append', name: '无轮转增长', invariant: '任何 append 型文件都必须登记保留窗口与归档工具', run: probeUnboundedAppend },
  { id: 'implicit-exemption', name: '无豁免假设', invariant: '例外必须显式声明并记账，不得硬编码放行名单', run: probeImplicitExemption },
  { id: 'credential-resource-loss', name: '凭据/资源消失', invariant: '任何曾被使用过的凭据与本地资源，其后消失都必须被巡检发现并尝试自愈', run: probeCredentialResourceLoss },
]

export function runProbes(only, ctx) {
  const picked = only?.length ? PATTERNS.filter((p) => only.includes(p.id)) : PATTERNS
  return picked.map((p) => {
    try {
      const r = p.run(ctx ?? {})
      return { id: p.id, class: p.name, invariant: p.invariant, pass: !!r.pass, detail: r.detail, evidence: r.evidence ?? null }
    } catch (err) {
      return { id: p.id, class: p.name, invariant: p.invariant, pass: false, detail: '探测器异常：' + String(err?.message ?? err).slice(0, 120), evidence: null }
    }
  })
}

function main() {
  const asJson = process.argv.includes('--json')
  const onlyIdx = process.argv.indexOf('--only')
  const only = onlyIdx >= 0 ? String(process.argv[onlyIdx + 1] ?? '').split(',').filter(Boolean) : null
  // 复用外部已采集的 lint：zero-margin 探针要读注入容量，重复跑 memory-lint 每次约 1.6 秒。
  const cacheIdx = process.argv.indexOf('--lint-cache')
  let ctxOverride = {}
  if (cacheIdx >= 0) {
    const p = process.argv[cacheIdx + 1]
    try {
      if (p && existsSync(p)) {
        const c = JSON.parse(readFileSync(p, 'utf8'))
        if (c.lint) ctxOverride.lint = c.lint
      }
    } catch {}
  }
  const rows = runProbes(only, ctxOverride)
  const failed = rows.filter((r) => !r.pass)
  const result = { checkedAt: new Date().toISOString(), ok: failed.length === 0, total: rows.length, failed: failed.length, rows }
  if (asJson) console.log(JSON.stringify(result, null, 2))
  else {
    console.log('失败模式分类学探测器：' + rows.length + ' 类，' + (failed.length === 0 ? '全部通过 ✓' : failed.length + ' 类异常 ✗'))
    for (const r of rows) console.log((r.pass ? '  ✓ ' : '  ✗ ') + r.id + '（' + r.class + '）— ' + r.detail)
  }
  if (failed.length > 0) process.exitCode = 2
}

if (process.argv[1]?.endsWith('failure-pattern-probes.mjs')) main()



