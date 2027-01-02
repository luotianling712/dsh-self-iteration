#!/usr/bin/env node
// 基线指标采集单源：发布门（hub-baseline-check）与失败模式探测器（failure-pattern-probes）共用同一套采集口径，
// 避免两处各自的解析正则漂移（S-014 类问题的根治）。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

// 包所在仓库根 = packages/core/lib/../.. = <repo>；工作区根 = 仓库根/../..（仅当仓库位于 <workspace>/projects/<repo> 时）。
// 这样从任何 cwd（包括宿主的 profile 目录）导入本模块，读取的工具、正例模板、宿主源码都指向同一份单源实现。
const HERE = dirname(fileURLToPath(import.meta.url))
// v4.2 修复：本模块在 domains/hub 下，同目录脚本（closeout/self-check）不在 HERE，
// 而在 core/lib；分域重构后仍写 join(HERE, …) 会让宿主 spawn 出 MODULE_NOT_FOUND（收尾永远「不可解析」）。
const LIBROOT = resolve(HERE, '..', '..')
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, 'packages', 'core', 'lib', 'probes.mjs'))) return dir
    dir = resolve(dir, '..')
  }
  return resolve(start, '..', '..', '..', '..')
}
export const REPO_ROOT = findRepoRoot(HERE)
export const PACKAGE_ROOT = join(REPO_ROOT, 'packages')
// 仓库根（含 packages/ 与 test/）：PACKAGE_ROOT 是 packages/，安装副本比对用的相对路径以仓库根为准。
// REPO_ROOT 由 findRepoRoot 计算（见上）
// 从包根逐级向上找包含 tools/ 与 notes/ 的工作区根；找不到时退回包根。
function detectWorkspace() {
  const roots = []
  if (process.env.DSH_SELF_ITERATION_WORKSPACE) return process.env.DSH_SELF_ITERATION_WORKSPACE
  // 工作区根特征：notes/ + tools/ + logs/ + AGENTS.md。
  // 仅 cwd 不可靠（宿主可能在 profile 目录），因此按「包位置 → DSH_HOME 所在盘 → 当前 cwd」顺序探测。
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const isWorkspace = (p) => p && existsSync(join(p, 'notes')) && existsSync(join(p, 'tools')) && existsSync(join(p, 'logs'))
  const candidates = [PACKAGE_ROOT, resolve(dshHome, '..'), resolve(dshHome, '..', '..'), process.cwd()]
  if (process.env.DSH_PROFILE_DIR) candidates.push(resolve(process.env.DSH_PROFILE_DIR, '..', '..'))
  // DSH_HOME 可能是 junction，真实目录所在盘符优先于 cwd 盘符。
  try {
    const real = existsSync(dshHome) ? readlinkSync(dshHome) : ''
    if (real) {
      const root = parse(resolve(real)).root
      // 仅扫 junction 真实盘符的一级目录，定位包含工作区特征（notes/tools/logs/AGENTS.md）的目录。
      try {
        for (const d of readdirSync(root, { withFileTypes: true })) {
          if (d.isDirectory()) candidates.push(join(root, d.name))
        }
      } catch {}
      candidates.push(root)
    }
  } catch {}
  candidates.push(parse(dshHome).root)
  roots.push(...candidates)
  for (const start of roots) {
    let cur = start
    for (let i = 0; cur && i < 6; i += 1) {
      if (isWorkspace(cur)) {
        // 同时命中多个目录（如盘根扫描）时，优先含 AGENTS.md 的工作区根。
        if (existsSync(join(cur, 'AGENTS.md'))) return cur
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  for (const start of roots) {
    let cur = start
    for (let i = 0; cur && i < 6; i += 1) {
      if (isWorkspace(cur)) return cur
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return PACKAGE_ROOT
}
export const WORKSPACE = detectWorkspace()
export const MEMDIR = join(homedir(), '.dsh', 'memory')
export const AUDIT = join(MEMDIR, 'audit.jsonl')
export const AUTO_LOG = join(MEMDIR, '_user', 'auto-write-debug.log')
export const TOOLS_DIR = join(WORKSPACE, 'tools')
const toolImpl = (name) => {
  const wrapper = join(TOOLS_DIR, name)
  // 薄包装只是转发；优先跑同目录实现，避免在未展开工作区布局时把工具解析到错误路径。
  if (existsSync(join(LIBROOT, name))) return join(LIBROOT, name)
  return wrapper
}
export const TRIAGE = toolImpl('plugin-issue-triage.mjs')

/** 记忆体检入口归记忆中枢（2027-01-02 边界整理）：自迭代不再自带实现，
 * 只探测对方 CLI 是否在。探测不到就返回 null —— 由调用方按「无数据」处理。 */
export function findHubHealthCli() {
  const candidates = [
    join(WORKSPACE, 'projects', 'dsh-memory-hub', 'tools', 'hub-health.mjs'),
  ]
  try {
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    const profRoot = join(dshHome, 'profiles')
    if (existsSync(profRoot)) {
      for (const d of readdirSync(profRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        candidates.push(join(profRoot, d.name, 'node_modules', 'dsh-memory-hub-local', 'tools', 'hub-health.mjs'))
      }
    }
  } catch {}
  for (const p of candidates) if (existsSync(p)) return p
  return null
}

export const LINT = findHubHealthCli()
export const SELF_CHECK = join(LIBROOT, 'proactive-self-check.mjs')
export const CLOSEOUT = join(LIBROOT, 'closeout.mjs')

// 代码指纹：把「宿主进程内存里加载的代码」与「磁盘上的当前代码」区分开。
// DSH 宿主进程启动后不会重载 ESM 模块，改磁盘文件对运行中的插件不生效；
// 没有指纹时这种失效是隐形的——日志里只看到「机检未通过」，看不出真正原因是没重启。
export function coreFingerprint() {
  // 覆盖全部加载模块：core/lib 下所有 .mjs + host/index.js。只 hash 内容（不混路径），
  // 改任何模块（含 signals/profile/strategy/self-heal/probes）都会变指纹并提示重启。
  const files = []
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full, rel + e.name + '/')
      else if (e.name.endsWith('.mjs')) files.push(['lib/' + rel + e.name, full])
    }
  }
  try {
      try {
    walk(LIBROOT, '')
  } catch {}
  } catch {}
    files.push(['host', resolve(LIBROOT, '..', '..', 'host', 'index.js')])
  const h = createHash('sha256')
  for (const [key, f] of files) {
    // 用**内容哈希**而不是 size+mtime：同步安装副本会刷新 mtime，
    // 用 mtime 会把「内容完全相同的一份拷贝」误判成「代码变了、需重启」。
    try { h.update(key + ':' + createHash('sha256').update(readFileSync(f)).digest('hex')) }
    catch { h.update(key + ':missing') }
  }
  return h.digest('hex').slice(0, 12)
}

// v4.2：宿主「是否需要重载」只看宿主模块图（host/index.js + 它直接 import 的 core 模块）。
// 供宿主子进程使用的模块（ci-watch、anomaly、inspect 等）改了不需要宿主重载——子进程每次从磁盘读。
// 不区分会导致「改了子进程模块 → 全量指纹变 → 注入永远说未加载」的误报。
const HOST_ENTRY_MODULES = [
  'domains/hub/hub-metrics', 'tasks', 'corrections', 'signals', 'profile', 'strategy', 'preferences',
  'effects', 'trace', 'snapshots', 'repair', 'hypothesize', 'habits', 'evaluate', 'observe', 'incident', 'data-dir',
]
export function hostCoreFingerprint() {
  const files = [['host', resolve(LIBROOT, '..', '..', 'host', 'index.js')]]
  for (const n of HOST_ENTRY_MODULES) files.push(['lib/' + n, join(LIBROOT, n + '.mjs')])
  const h = createHash('sha256')
  for (const [key, f] of files) {
    try { h.update(key + ':' + createHash('sha256').update(readFileSync(f)).digest('hex')) }
    catch { h.update(key + ':missing') }
  }
  return h.digest('hex').slice(0, 12)
}
export const LEDGER = join(WORKSPACE, 'logs', 'plugin-runtime-issues.md')
// 实现单源：薄包装只是转发，读源码/源码目录时必须指向本包的真实实现。
export const CORE_LIB = resolve(HERE, '..', '..')
export const HANDOFF_SRC = join(WORKSPACE, 'projects', 'dsh-memory-hub', 'packages', 'auto-handoff', 'lib', 'auto-handoff-host.js')

export function pct(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor((s.length - 1) * p)]
}

export function readJsonl(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter(Boolean)
}

export function runLint() {
  // 记忆中枢不在（独立安装自迭代）→ 没有数据，交给调用方按「无数据」处理，绝不自己补算。
  if (!LINT) return { indexBytes: null, indexChars: null, lintErrors: null, lintWarnings: null, activeMemories: null, highSimilar: null, rawTail: '' }
  let out = ''
  let errOut = ''
  try {
    out = execFileSync(process.execPath, [LINT, '--json'], { cwd: WORKSPACE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
  } catch (err) { out = err.stdout ?? ''; errOut = err.stderr ?? '' }
  // 2026-12-31 修复：改读 --json 的完整 duplicatePairTotal。文本输出只渲染前 12 条高相似对，
  // 之前解析文本得到 highSimilar 恒 ≤12（门限 15 永远测不到），与 proactive-self-check 的 JSON 口径不一致。
  if (out.includes('{')) {
    try {
      const j = JSON.parse(out.slice(out.indexOf('{')))
      return {
        indexBytes: j.indexBytesTotal ?? null,
        indexChars: j.indexCharsTotal ?? null,
        lintErrors: j.errors?.length ?? null,
        lintWarnings: j.warnings?.length ?? null,
        activeMemories: j.counts?.memories ?? null,
        highSimilar: j.duplicatePairTotal ?? j.duplicatePairs?.length ?? 0,
        rawTail: '',
      }
    } catch {}
  }
  // JSON 不可解析时才回退文本解析；此时高相似对只可能是展示条数，置 null 不用它判门限。
  const text = out + errOut
  const idx = /索引 (\d+) B/.exec(text)
  const errs = /错误 (\d+)(?: 项|:)/.exec(text)
  const warns = /警告 (\d+)/.exec(text)
  const mem = /记忆 (\d+)（user (\d+) \/ project (\d+)）/.exec(text)
  return {
    indexBytes: idx ? +idx[1] : null,
    indexChars: /（上限 \d+ B、(\d+) 字）/.exec(text)?.[1] ?? null,
    lintErrors: errs ? +errs[1] : null,
    lintWarnings: warns ? +warns[1] : null,
    activeMemories: mem ? +mem[1] : null,
    highSimilar: null,
    rawTail: text.split(/\r?\n/).slice(0, 8).join('\n'),
  }
}
// 实时注入读数：与宿主 auto-memory 的 renderMemoryIndexDetail 同口径
// （user 索引 + project 索引，按 maxBytes 截断；预算内每条索引行 1 条）。
// 审计日志是会话级定格快照，容量治理后不会刷新；门禁若继续读旧快照会永久误拦。
export function liveInjection(opts = {}) {
  const memoryDir = opts.memoryDir ?? MEMDIR
  const maxBytes = opts.maxBytes ?? 16384
  const lines = []
  for (const dir of [join(memoryDir, '_user'), ...(opts.projectDirs ?? findProjectDirs(memoryDir))]) {
    const idxFile = join(dir, 'MEMORY.md')
    if (!existsSync(idxFile)) continue
    // 软静音（disabled: true）的条目仍留在 MEMORY.md，但不注入；读索引行时必须排除，
    // 否则注入读数虚高（2026-12-31 实测 count 166 而实际注入少 3 条）。
    const muted = new Set()
    try {
      for (const n of readdirSync(dir)) {
        if (!n.endsWith('.md') || n === 'MEMORY.md') continue
        const head = readFileSync(join(dir, n), 'utf8').split('\n---')[0]
        if (/^disabled:\s*true/m.test(head)) muted.add(n.replace(/\.md$/i, ''))
      }
    } catch {}
    for (const line of readFileSync(idxFile, 'utf8').split(/\r?\n/)) {
      const m = /^- \[[^\]]+\]\([^)]+\.md\)/.exec(line)
      if (!m) continue
      const file = (line.match(/^- \[[^\]]+\]\(([^)]+)\.md\)/)?.[1] ?? '').split('/').pop()
      if (file && muted.has(file)) continue
      lines.push(line)
    }
  }
  // 全量索引字节（与 memory-lint 的 indexBytesTotal 同口径：含 MEMORY.md 全部行，未按预算截断）。
  // 多源交叉必须拿「同一不变量的两套独立测量」比，不能用截断后的 bytes 去比全量 indexBytes。
  const rawBytes = lines.reduce((s, l) => s + Buffer.byteLength(l + '\n', 'utf8'), 0)
  let allIndexBytes = 0
  for (const dir of [join(memoryDir, '_user'), ...(opts.projectDirs ?? findProjectDirs(memoryDir))]) {
    const idxFile = join(dir, 'MEMORY.md')
    if (existsSync(idxFile)) allIndexBytes += Buffer.byteLength(readFileSync(idxFile, 'utf8'), 'utf8')
  }
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
  const names = lines.map((l) => norm(l.match(/^- \[[^\]]+\]\(([^)]+)\.md\)/)?.[1] ?? ''))
  let used = 0
  let count = 0
  for (const line of lines) {
    const sz = Buffer.byteLength(line + '\n', 'utf8')
    if (used + sz > maxBytes) break
    used += sz
    count += 1
  }
  return { injectedCount: count, bytes: used, rawBytes: allIndexBytes, indexBytes: allIndexBytes, activeRows: lines.length, totalRows: lines.length, names }
}

// ── 真实注入读数（2027-01-02）───────────────────────────────────────────────
// liveInjection 自称「与宿主 renderMemoryIndexDetail 同口径」，实测并非：它把**全部** project 桶累加、
// 用单一预算按行序装填、不看 pinned。真实算法（安装副本 auto-memory-host.js 的 prompt.ts 分支）是：
// 只取当前 cwd 那一个 project 桶；净预算 = maxBytes - 写入指导文本 - 协议壳 - 96 余量；pinned(📌) 与
// header/小节行 score=2 先装填；两层时 project 先拿 available*0.6、user 拿其余，再按 [user, project] 回流补齐。
// 对拍真值：audit.jsonl 最后一条 injected=155 / truncated=56，本函数复现同值（2027-01-02 实测）。
// 命名分工：liveInjection 保留原语义给 multi-source 的「全量索引 vs lint 全量」交叉用，两者别合并。
export const INDEX_OVERHEAD_BYTES = 1747

/** 会话 cwd → 记忆中枢的 project 桶目录名（照抄宿主 projectKey：末 64 位可读段 + ~p2~ + 路径哈希）。 */
function legacyProjectDirName(cwd) {
  let readable = ''
  let sep = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') { if (!sep) readable += '-'; sep = true }
    else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) { readable += ch; sep = false }
    else { readable += '~' + code.toString(16).toUpperCase().padStart(4, '0'); sep = false }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export function projectSlugFor(cwd) {
  if (!cwd) return null
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(cwd) || (process.platform === 'win32' && cwd.startsWith('//'))
  const p = windows
    ? win32.normalize(cwd).replace(/^[a-z]:/i, (d) => d.toLowerCase()).replace(/\\+$/, '')
    : (posix.normalize(cwd).replace(/\/+$/, '') || '/')
  const head = legacyProjectDirName(p).slice(2, -2).slice(-64)
  return `--${head}~p2~${createHash('sha256').update(`${windows ? 'windows' : 'posix'}\0${p}`).digest('hex')}--`
}

/**
 * 宿主下一轮真正注入哪些索引行：复现 renderMemoryIndexDetail 的装填顺序，返回注入/截断名单。
 * 只作读数与治理候选来源；判据仍是 hub-limits（indexBytes/injectedCount）。
 */
export function realInjection(opts = {}) {
  const memoryDir = opts.memoryDir ?? MEMDIR
  const cwd = opts.cwd ?? WORKSPACE
  const maxBytes = opts.maxBytes ?? 16384
  const netBudget = Math.max(1024, maxBytes - INDEX_OVERHEAD_BYTES)
  const readIdx = (dir) => {
    const f = join(dir, 'MEMORY.md')
    return existsSync(f) ? readFileSync(f, 'utf8') : null
  }
  const userIdx = readIdx(join(memoryDir, '_user'))
  const slug = projectSlugFor(cwd)
  const projIdx = slug ? readIdx(join(memoryDir, slug)) : null
  const sections = []
  if (userIdx !== null) sections.push({ scope: 'user', text: '## User memories\n\n' + userIdx })
  if (projIdx !== null) sections.push({ scope: 'project', text: '## Project memories\n\n' + projIdx })
  if (!sections.length) {
    return { maxBytes, netBudget, totalBytes: 0, bytes: 0, injectedCount: 0, truncatedCount: 0, injected: [], truncated: [], activeRows: 0, scopes: [] }
  }
  const nameOf = (line) => /^- \[.*\]\(([^)\s]+)\.md\)/.exec(line)?.[1] ?? null
  const header = [{ text: '# Persistent memory index' }, { text: '' }]
  const rawLines = header.map((r) => ({ ...r }))
  for (const [i, s] of sections.entries()) {
    for (const t of s.text.split('\n')) rawLines.push({ text: t, scope: s.scope, name: nameOf(t) })
    if (i < sections.length - 1) rawLines.push({ text: '', scope: s.scope, name: null })
  }
  const lineSize = (row) => Buffer.byteLength(row.text + '\n', 'utf8')
  const totalBytes = Buffer.byteLength(rawLines.map((r) => r.text).join('\n'), 'utf8')
  const items = rawLines.filter((r) => r.name !== null && r.scope !== undefined)
  let keptSet = null
  if (totalBytes > netBudget) {
    const twoLayer = sections.length === 2
    const reorder = (pool) => pool
      .map((line, i) => ({ line, i, score: line.name === null || line.text.includes(' 📌') ? 2 : 0 }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((e) => e.line)
    const userPool = twoLayer ? rawLines.filter((r) => r.scope === 'user') : []
    const projPool = twoLayer ? rawLines.filter((r) => r.scope === 'project') : rawLines
    const uOrdered = reorder(userPool)
    const pOrdered = reorder(projPool)
    const take = (pool, cap) => {
      const kept = []
      let used = 0
      for (const line of pool) {
        const s = lineSize(line)
        if (used + s > cap) continue
        kept.push(line)
        used += s
      }
      return { kept, size: used }
    }
    const keptHeader = twoLayer ? header : []
    const headerBytes = keptHeader.reduce((sum, r) => sum + lineSize(r), 0)
    const available = netBudget - headerBytes
    const p = take(pOrdered, twoLayer ? Math.floor(available * 0.6) : available)
    const u = twoLayer ? take(uOrdered, available - p.size) : { kept: [], size: 0 }
    keptSet = new Set([...keptHeader, ...p.kept, ...u.kept])
    let usedTotal = headerBytes + p.size + u.size
    for (const line of [...uOrdered, ...pOrdered]) {
      if (keptSet.has(line)) continue
      const s = lineSize(line)
      if (usedTotal + s > netBudget) continue
      keptSet.add(line)
      usedTotal += s
    }
  }
  const included = (row) => keptSet === null || keptSet.has(row)
  const injected = items.filter(included).map((r) => r.name)
  const truncated = items.filter((r) => !included(r)).map((r) => r.name)
  const bytes = items.filter(included).reduce((sum, r) => sum + lineSize(r), 0)
  return {
    maxBytes, netBudget, totalBytes, bytes,
    injectedCount: injected.length, truncatedCount: truncated.length,
    injected, truncated, activeRows: items.length,
    scopes: sections.map((s) => s.scope),
  }
}

function findProjectDirs(memoryDir) {
  try {
    return readdirSync(memoryDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('--f-') && d.name.endsWith('--') && existsSync(join(memoryDir, d.name, 'MEMORY.md')))
      .map((d) => join(memoryDir, d.name))
  } catch { return [] }
}

export function runTriage() {
  const out = execFileSync(process.execPath, [TRIAGE, '--json'], { cwd: WORKSPACE, encoding: 'utf8' })
  return JSON.parse(out)
}

export function collectLogs() {
  if (!existsSync(AUTO_LOG)) {
    return { startCount: 0, promptCharsLast20Median: 0, writtenErrors: 0, writtenMaxTokens: 0 }
  }
  const events = readJsonl(AUTO_LOG)
  const lines = events.length ? null : readFileSync(AUTO_LOG, 'utf8').split(/\r?\n/)
  const starts = (lines ?? []).map((l) => /^\S+ start (\{.*\})$/.exec(l)).filter(Boolean).map((m) => JSON.parse(m[1]))
  const promptChars = starts.map((x) => x.promptChars).filter(Number.isFinite)
  const written = (lines ?? []).map((l) => /^\S+ written (\{.*\})$/.exec(l)).filter(Boolean).map((m) => JSON.parse(m[1]))
  // 与记忆中枢同口径（2027-01-02）：写入被输入校验拒绝（名称未 kebab-case、超长等）时 written=0、
  // 无落盘副作用，属校验按设计生效；计入错误会让一次历史校验拒绝永久报红。
  const isBenignError = (x) => (x.written ?? 0) === 0
    && (x.errors ?? []).every((e) => /must normalize|kebab-case|too long|invalid|not allowed|拒绝|超长/i.test(String(e)))
  return {
    startCount: starts.length,
    promptCharsLast20Median: pct(promptChars.slice(-20), 0.5),
    writtenErrors: written.filter((x) => (x.errors?.length ?? 0) > 0 && !isBenignError(x)).length,
    writtenMaxTokens: written.filter((x) => x.finishKind === 'max-tokens').length,
  }
}

export function sha256(file) {
  return createHash('sha256').update(readFileSync(file, 'utf8')).digest('hex')
}

/** 记忆中枢源码文件定位（供静态检查读对方实现用）：源码工作区优先，其次安装副本。 */
export function findHubSource(rel) {
  const candidates = [join(WORKSPACE, 'projects', 'dsh-memory-hub', rel)]
  try {
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    const profRoot = join(dshHome, 'profiles')
    if (existsSync(profRoot)) {
      for (const d of readdirSync(profRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        candidates.push(join(profRoot, d.name, 'node_modules', 'dsh-memory-hub-local', rel))
      }
    }
  } catch {}
  for (const p of candidates) if (existsSync(p)) return p
  return null
}

export const HUB_BASELINE_SRC = findHubSource(join('packages', 'core', 'lib', 'hub-baseline.js'))
