// 自迭代宿主：每轮结束自动跑「机检 + 纠正台账」，结果写入运行期台账。
// 未闭环项的 systemPrompt 注入在 v0.2 提供（需确认宿主服务的 section 签名）；本版用控制台告警。
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { record } from '../core/lib/corrections.mjs'

export const name = 'dsh-self-iteration'
export const inject = []

const HERE = dirname(fileURLToPath(import.meta.url))
const CORE_LIB = join(HERE, '..', 'core', 'lib')

let cfg = {}
const dataDir = () =>
  cfg.dataDir || process.env.DSH_SELF_ITERATION_DATA_DIR || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

function runCheck(script, cwd, timeoutMs = 120000) {
  const r = spawnSync(process.execPath, [join(CORE_LIB, script)], { cwd, encoding: 'utf8', timeout: timeoutMs })
  return { code: r.status ?? 1, tail: (r.stdout || '').slice(-1500) }
}

export function apply(ctx, config = {}) {
  cfg = config || {}
  const dir = dataDir()
  try { mkdirSync(dir, { recursive: true }) } catch {}
  if (typeof ctx?.on !== 'function') return

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const cwd = cfg.workspaceDir || process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
    const check = runCheck('proactive-self-check.mjs', cwd)
    let corr = { added: 0, open: 0 }
    try { corr = record({ ledger: join(dir, 'corrections.jsonl') }) } catch {}
    const rec = {
      at: Date.now(),
      cwd,
      proactiveExit: check.code,
      failed: check.code !== 0,
      correctionsAdded: corr.added,
      correctionsOpen: corr.open,
      tail: check.tail,
    }
    try { appendFileSync(join(dir, 'closeout.jsonl'), JSON.stringify(rec) + '\n') } catch {}
    if (rec.failed || rec.correctionsOpen > 0) {
      try {
        console.warn(`[self-iteration] 收尾未通过：机检 exit=${rec.proactiveExit}，未闭环纠错 ${rec.correctionsOpen} 条（见 ${join(dir, 'closeout.jsonl')}）`)
      } catch {}
    }
  })
}
