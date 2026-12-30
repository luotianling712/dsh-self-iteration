// 纠正台账（自包含版）：不依赖 memory-hub，自带 zstd 解帧与会话日志定位。
// CLI：--session-log <路径> | --status | --close <seq> --mechanism <文件> [--note <说明>]
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function decodeZstdMultiFrame(buf) {
  // 多帧 zstd 不能用 zstdDecompressSync(整段) 一次解完：Node 只解第一帧就返回，后续帧被静默丢弃
  // （真实会话日志 2955 帧只会读出 session 头 195 字符，userTexts 恒为 0 条）。
  // 逐帧切分：从当前帧头向后找下一个 MAGIC；若该切分解压失败（MAGIC 落在压缩数据内部），继续向后找。
  const frames = []
  let off = 0
  while (off < buf.length) {
    let end = buf.indexOf(MAGIC, off + 4)
    let decoded = null
    while (true) {
      const seg = buf.subarray(off, end < 0 ? buf.length : end)
      try { decoded = zstdDecompressSync(seg); break } catch {}
      if (end < 0) break
      end = buf.indexOf(MAGIC, end + 4)
    }
    if (decoded === null) break
    frames.push(decoded)
    if (end < 0) break
    off = end
  }
  return Buffer.concat(frames).toString('utf8')
}

export const dshHome = (env = process.env) => env.DSH_HOME || join(homedir(), '.dsh')

export function findSessionLogs(arg, env = process.env) {
  if (arg && existsSync(arg) && statSync(arg).isFile()) return [arg]
  const root = join(dshHome(env), 'sessions')
  if (!existsSync(root)) return []
  const out = []
  for (const bucket of readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue
    const bdir = join(root, bucket.name)
    for (const s of readdirSync(bdir, { withFileTypes: true })) {
      const p = join(bdir, s.name, 'session.v4.jsonl.zstd')
      if (existsSync(p)) out.push(p)
    }
  }
  return out
}

// 强 cue：本身已带明确纠错语义。
const STRONG_CUES = [
  '按设定', '按约定', '为什么你', '你搞错', '别老是', '再这样', '要我提醒',
  '要我骂', '我要骂', '不是这个意思', '我说的是', '你根本没', '说了用', '又这样',
]
// 弱 cue：单独出现可能只是叙述。例如「我说过……你自己评判最优解，我给你最高权限」
// 是授权指令而不是纠正（seq=5450 误判）。弱 cue 必须同时出现否定/质问/纠错语义才算命中。
const WEAK_CUES = ['我说了', '我说过', '你怎么', '不对', '错了']
const CORRECTION_SEMANTICS = /不要|别|不是|没有|没按|没做|没改|没理解|不对|错了|为什么|怎么|不该|不能|不应该|又/

export const LEDGER = join(dshHome(), 'data', 'dsh-self-iteration', 'corrections.jsonl')

export function readLedger(ledger = LEDGER) {
  let raw = ''
  try { raw = readFileSync(ledger, 'utf8') } catch { return [] }
  return raw.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

export function writeLedger(rows, ledger = LEDGER) {
  mkdirSync(dirname(ledger), { recursive: true })
  writeFileSync(ledger, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}

export function userTexts(logPaths) {
  const out = []
  for (const p of logPaths) {
    let text = ''
    try {
      const raw = readFileSync(p)
      text = raw.subarray(0, 4).equals(MAGIC) ? decodeZstdMultiFrame(raw) : raw.toString('utf8')
    } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      if (rec?.type !== 'user/message') continue
      const content = rec?.data?.content
      if (!Array.isArray(content)) continue
      const txt = content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
      if (!txt.trim() || /^\[会话交接\]/.test(txt.trim())) continue
      const clean = txt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\s+/g, ' ').trim()
      if (clean) out.push({ seq: rec.seq, at: rec.time ?? 0, text: clean })
    }
  }
  return out
}

export function detect(items) {
  const hits = []
  for (const it of items) {
    let cue = STRONG_CUES.find((c) => it.text.includes(c))
    if (!cue) {
      const weak = WEAK_CUES.find((c) => it.text.includes(c))
      if (weak && CORRECTION_SEMANTICS.test(it.text)) cue = weak
    }
    if (cue) hits.push({ seq: it.seq, at: it.at || Date.now(), cue, snippet: it.text.slice(0, 200) })
  }
  return hits
}

export function listOpen(rows) {
  return rows.filter((r) => r.status !== 'closed')
}

export function closeEntry(seq, mechanism, note = '', ledger = LEDGER) {
  const rows = readLedger(ledger)
  const target = rows.find((r) => r.seq === Number(seq))
  if (!target) return { ok: false, error: `台账里没有 seq=${seq}` }
  if (!existsSync(mechanism)) return { ok: false, error: `机制文件不存在：${mechanism}` }
  const st = statSync(mechanism)
  if (st.mtimeMs < target.at) return { ok: false, error: '机制文件早于纠错时间，不能作为闭环证据' }
  target.status = 'closed'
  target.closedAt = Date.now()
  target.mechanism = mechanism
  target.mechanismMtime = st.mtimeMs
  target.note = note
  writeLedger(rows, ledger)
  return { ok: true, seq: target.seq, mechanism }
}

export function record({ logPath, ledger = LEDGER, sessionId } = {}) {
  const rows = readLedger(ledger)
  const all = findSessionLogs(logPath)
  const logs = sessionId ? all.filter((p) => p.includes(sessionId)) : all.slice(-1)
  const items = userTexts(logs)
  const hits = detect(items)
  let added = 0
  for (const h of hits) {
    if (rows.some((r) => r.seq === h.seq)) continue
    rows.push({ ...h, status: 'open', closedAt: null, mechanism: null, note: null })
    added++
  }
  if (added) writeLedger(rows, ledger)
  return { items: items.length, hits: hits.length, added, open: listOpen(rows).length }
}

export function main(argv = process.argv.slice(2)) {
  const flag = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined }
  if (argv.includes('--status')) {
    const rows = readLedger()
    const open = listOpen(rows)
    console.log(`台账 ${LEDGER}：共 ${rows.length} 条，open ${open.length} 条`)
    for (const r of rows) console.log(`  seq=${r.seq} ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} [${r.status}] ${r.cue}`)
    process.exitCode = open.length ? 1 : 0
    return
  }
  if (argv.includes('--close')) {
    const seq = flag('--close')
    const r = closeEntry(seq, flag('--mechanism'), flag('--note') ?? '')
    console.log(r.ok ? `已闭环 seq=${r.seq} → ${r.mechanism}` : `失败：${r.error}`)
    process.exitCode = r.ok ? 0 : 1
    return
  }
  const res = record({ logPath: flag('--session-log') })
  console.log(`扫描用户消息 ${res.items} 条，命中纠正 ${res.hits} 处，新登记 ${res.added} 条；open ${res.open} 条`)
  if (res.open) {
    console.log('【未闭环】用 --close <seq> --mechanism <晚于纠错的机制文件> 闭环')
    process.exitCode = 1
  }
}

if (process.argv[1]?.endsWith('corrections.mjs') || process.argv[1]?.endsWith('session-correction-check.mjs')) main()
