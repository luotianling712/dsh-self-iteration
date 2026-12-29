// 自迭代宿主：在每轮结束时自动跑一次机检，并把结果写进运行期台账。
// 注入提醒（把未闭环项塞进下一轮 systemPrompt）在 v0.2 提供；本版用控制台告警。
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const name = 'dsh-self-iteration'
export const inject = []

const HERE = dirname(fileURLToPath(import.meta.url))
const CORE_LIB = join(HERE, '..', 'core', 'lib')

let cfg = {}
const dataDir = () =>
  cfg.dataDir || process.env.DSH_SELF_ITERATION_DATA_DIR || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

function runCheck(script, cwd, timeoutMs = 120000) {
  const r = spawnSync(process.execPath, [join(CORE_LIB, script)], { cwd, encoding: 'utf8', timeout: timeoutMs })
  return { code: r.status ?? 1, tail: (r.stdout || '').slice(-1500), err: (r.stderr || '').slice(-500) }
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
    const record = {
      at: Date.now(),
      cwd,
      proactiveExit: check.code,
      failed: check.code !== 0,
      tail: check.tail,
    }
    try { appendFileSync(join(dir, 'closeout.jsonl'), JSON.stringify(record) + '\n') } catch {}
    if (check.code !== 0) {
      try {
        console.warn('[self-iteration] 收尾机检未通过（exit ' + check.code + '），详见 ' + join(dir, 'closeout.jsonl'))
      } catch {}
    }
  })
}
