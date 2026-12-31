// 资源基线：从「实际用过的路径」自动长出基线，用来发现没预设过的问题。
// 来由（2026-12-31）：检查项是穷举的，没写过的类型永远不被发现。这里不猜具体文件，
// 而是记录会话命令里出现过的绝对路径；某条高频路径后来消失，就是「用过、现在没了」的信号。
// 分类：self（种子目录内：DSH_HOME / REPO_ROOT / workspace 的 code）可自动恢复；external 只报。
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { DATA_DIR } from './data-dir.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

export const BASELINE = join(DATA_DIR, 'resource-baseline.json')

const WIN_PATH = /[A-Za-z]:(?:\\+|\/)[^\s"'|<>*?]+/g
const POSIX_PATH = /\/(?:home|opt|etc|var|usr|root)[^\s"'|<>*?]+/g

// 明显噪音：依赖树、缓存、临时产物
const NOISE = /node_modules|\.pnpm-store|\/proc\/|\/sys\/|\/tmp\/|\/cache\/|\.git\/|\\Temp\\|\\dist\\|\.asar|\.zstd$|\.log$|\.jsonl$/
const KEEP_EXT = /\.(mjs|cjs|js|json|yml|yaml|md|ps1|cmd|pem|key|pub|conf|sh)$/

/** 盘符路径统一成单反斜杠形式；POSIX 路径保持原样。 */
function normalizePath(p) {
  let s = String(p)
  // 截断到第一个「不该出现在路径里」的字符：换行、中文标点、引号、括号等
  s = s.split(/[\r\n"'`【】；，。（）\u4e00-\u9fa5:]/).filter(Boolean)[0] ?? s
  s = s.replace(/[.,;:)\]]+$/, '')
  if (/^[A-Za-z]:/.test(s)) s = s.replace(/\//g, '\\').replace(/\\{2,}/g, '\\')
  return s
}

export function extractPaths(text) {
  if (!text) return []
  const out = new Set()
  for (const m of String(text).match(WIN_PATH) ?? []) {
    const p = normalizePath(m)
    if (NOISE.test(p)) continue
    if (!KEEP_EXT.test(p) && !/\.(ssh|oci|dsh|git)(\\|\/|$)/i.test(p)) continue
    out.add(p)
  }
  for (const m of String(text).match(POSIX_PATH) ?? []) {
    const p = normalizePath(m)
    if (NOISE.test(p)) continue
    out.add(p)
  }
  return [...out]
}

/** 种子目录：self 类资源必须在这些前缀之下，才允许「自动恢复」。
 * 不写死本机路径（仓库不变量 I3）：用 DSH_HOME（含 junction 真实路径）与推算出的 WORKSPACE。 */
export function seedRoots() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  let realHome = null
  try { realHome = realpathSync(home) } catch {}
  return [...new Set([home, realHome, process.env.DSH_SELF_ITERATION_WORKSPACE || WORKSPACE].filter(Boolean).map((p) => resolve(p)))]
}

export function classify(p, roots = seedRoots()) {
  const n = normalize(p).toLowerCase()
  for (const r of roots) {
    const rn = normalize(r).toLowerCase().replace(/\\$/, '')
    if (n === rn || n.startsWith(rn + sep) || n.startsWith(rn + '/')) return 'self'
  }
  return 'external'
}

function readBaseline() {
  try { return JSON.parse(readFileSync(BASELINE, 'utf8')) } catch { return { entries: {} } }
}

function writeBaseline(b) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(BASELINE, JSON.stringify(b, null, 2), 'utf8') } catch {}
}

/** 把一批「观察到被使用」的路径并进基线（幂等，计数累加）。 */
export function recordUsage(paths, { roots = seedRoots(), at = new Date().toISOString() } = {}) {
  const b = readBaseline()
  let added = 0
  for (const raw of paths) {
    const p = String(raw).trim()
    if (!p) continue
    const e = b.entries[p] ?? (b.entries[p] = { count: 0, first: at, last: at, cls: classify(p, roots) })
    e.count += 1
    e.last = at
    e.cls = classify(p, roots)
    added++
  }
  writeBaseline(b)
return { added, total: Object.keys(b.entries).length }
}

/** 基线里「用过 ≥2 次、最后一次在 maxAgeDays 内、现在不存在」的条目。
 * 默认只报 self 类：external（远程机路径等）本地本来就不存在，报出来是噪音。 */
export function detectVanished({ roots = seedRoots(), minCount = 2, maxAgeDays = 14, includeExternal = false, now = Date.now() } = {}) {
  const b = readBaseline()
  const out = []
  for (const [p, e] of Object.entries(b.entries)) {
    if (!e || e.count < minCount) continue
    const last = Date.parse(e.last ?? 0) || 0
    if (now - last > maxAgeDays * 86400000) continue
    const cls = classify(p, roots)
    if (!includeExternal && cls !== 'self') continue
    let exists = false
    try { exists = existsSync(p) } catch { exists = false }
    if (exists) continue
    out.push({ path: p, count: e.count, last: e.last, cls })
  }
  return out
}

/** 从最近会话文本里补充观察（调用方负责提供文本，模块不读 zstd）。 */
export function observeSessionText(text, opts = {}) {
  return recordUsage(extractPaths(text), opts)
}

/** 按 zstd 帧魔数切分并解压（会话文件是多帧拼接，zstdDecompressSync 只解第一帧）。 */
function decompressSessionFile(file) {
  const buf = readFileSync(file)
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offs = []
  let i = 0
  while (i < buf.length - 4) {
    const at = buf.indexOf(MAGIC, i)
    if (at < 0) break
    offs.push(at)
    i = at + 4
  }
  const parts = []
  for (let k = 0; k < offs.length; k++) {
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length
    try { parts.push(zstdDecompressSync(buf.subarray(offs[k], end)).toString('utf8')) } catch {}
  }
  return parts.join('\n')
}

/**
 * 扫最近若干个会话转写，提取路径并并入基线。会话目录默认 DSH_HOME/sessions。
 * 只用文件名 mtime 排序取最新的 limit 个，单文件超过 maxBytes 跳过，避免收尾变慢。
 */
export function scanRecentSessions({ sessionsDir, limit = 3, maxBytes = 8 * 1024 * 1024, roots = seedRoots() } = {}) {
  const dir = sessionsDir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
  const files = []
  const walk = (d, depth) => {
    if (depth > 4) return
    let names = []
    try { names = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of names) {
      const p = join(d, e.name)
      if (e.isDirectory()) { walk(p, depth + 1); continue }
      if (!e.name.endsWith('.zstd')) continue
      let st
      try { st = statSync(p) } catch { continue }
      if (st.size > maxBytes) continue
      files.push({ p, mtime: st.mtimeMs })
    }
  }
  walk(dir, 0)
  files.sort((a, b) => b.mtime - a.mtime)
  let scanned = 0
  const allPaths = []
  for (const f of files.slice(0, limit)) {
    try { allPaths.push(...extractPaths(decompressSessionFile(f.p))); scanned++ } catch {}
  }
  const rec = recordUsage(allPaths, { roots })
  return { scanned, paths: allPaths.length, ...rec }
}
