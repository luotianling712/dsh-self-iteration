// 自迭代宿主：每轮结束自动跑「机检 + 纠正台账」，并把未闭环状态注入 systemPrompt。
// 注入 API 依据 memory-hub 用法：ctx.systemPrompt.section({ name, order, text: (context) => string })。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { record } from '../core/lib/corrections.mjs'
import { WORKSPACE, coreFingerprint } from '../core/lib/hub-metrics.mjs'
import { runCloseout } from '../core/lib/closeout.mjs'

export const name = 'dsh-self-iteration'
export const inject = ['systemPrompt']

const HERE = dirname(fileURLToPath(import.meta.url))
const SECTION = 'self-iteration'

let cfg = {}
// 本进程加载代码的指纹（启动时算一次）；与磁盘当前指纹不一致 = 宿主没重载代码。
const LOADED_FINGERPRINT = coreFingerprint()
const dataDir = () =>
  cfg.dataDir || process.env.DSH_SELF_ITERATION_DATA_DIR || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

function readLast(file) {
  try {
    const rows = readFileSync(file, 'utf8').trim().split('\n')
    const last = rows[rows.length - 1]
    return last ? JSON.parse(last) : null
  } catch { return null }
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
let cache = { at: 0, text: '' }
export function statusText(force = false) {
  const now = Date.now()
  if (!force && now - cache.at < 5000) return cache.text
  const dir = dataDir()
  const closeout = readLast(join(dir, 'closeout.jsonl'))
  const open = countOpen(join(dir, 'corrections.jsonl'))
  const parts = []
  if (open > 0) parts.push(`有 ${open} 条用户纠正未闭环（用 session-correction-check --status 查看）`)
  if (closeout?.failed) parts.push(`上一轮收尾机检未通过（exit ${closeout.proactiveExit}）`)
  // 指纹不一致或缺失：说明写这条记录的进程用的不是磁盘当前代码，改代码尚未生效。
  const diskFingerprint = coreFingerprint()
  if (closeout && closeout.coreFingerprint !== diskFingerprint) {
    parts.push(`宿主未加载最新代码（记录指纹 ${closeout.coreFingerprint ?? '缺失'} ≠ 磁盘 ${diskFingerprint}），需重启 DSH 才生效`)
  }
  const sev = closeout?.severity
  const sevText = sev && (sev.blocking || sev.advisory)
    ? `分级：blocking ${sev.blocking}、advisory ${sev.advisory}、n/a ${sev.skipped ?? 0}`
    : ''
  if (sevText && !closeout?.failed) parts.push(sevText)
  const text = parts.length ? `【自迭代】${parts.join('；')}。闭环前不要声称本轮已完成。` : ''
  cache = { at: now, text }
  return text
}

export function apply(ctx, config = {}) {
  cfg = config || {}
  const dir = dataDir()
  try { mkdirSync(dir, { recursive: true }) } catch {}

  if (typeof ctx?.systemPrompt?.section === 'function') {
    ctx.systemPrompt.section({ name: SECTION, order: 5000, text: () => statusText() })
  }

  if (typeof ctx?.on !== 'function') return

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const cwd = cfg.workspaceDir || process.env.DSH_SELF_ITERATION_WORKSPACE || WORKSPACE

    // 异步运行收尾检查器（机检 + 纠正台账 + 词面自检 + 可审计撤销），不阻塞事件循环。
    // 结果落台账后，下一轮 section 才会读到。
    void (async () => {
      let failed = true
      let proactiveExit = 1
      let correctionsOpen = 0
      let tail = ''
      let severity = null
      try {
        const r = await runCloseout({ workspace: cwd, ledger: join(dir, 'corrections.jsonl') })
        failed = !r.ok
        proactiveExit = r.proactiveExit
        correctionsOpen = r.correctionsOpen
        severity = r.severity
        tail = r.issues.join('；').slice(-1500)
      } catch (err) {
        tail = '收尾检查器异常：' + String(err?.message ?? err).slice(0, 200)
      }
      let corr = { added: 0, open: correctionsOpen }
      try { corr = record({ ledger: join(dir, 'corrections.jsonl'), sessionId: session?.id }) } catch {}
      const rec = {
        at: Date.now(),
        cwd,
        proactiveExit,
        failed,
        correctionsAdded: corr.added,
        correctionsOpen: corr.open,
        severity,
        coreFingerprint: LOADED_FINGERPRINT,
        tail,
      }
      try { appendFileSync(join(dir, 'closeout.jsonl'), JSON.stringify(rec) + '\n') } catch {}
      cache.at = 0 // 让下一轮注入立即反映新状态
      if (rec.failed || rec.correctionsOpen > 0) {
        try {
          console.warn(`[self-iteration] 收尾未通过：机检 exit=${rec.proactiveExit}，未闭环纠错 ${rec.correctionsOpen} 条（见 ${join(dir, 'closeout.jsonl')}）`)
        } catch {}
      }
    })()
  })
}
