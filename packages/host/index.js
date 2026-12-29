// 自迭代宿主（v0.1.0 骨架）
// 职责：在每轮结束时记录事件，为后续「未闭环注入」与「运行时探针」提供挂点。
// 当前版本只做事件记录，不改变任何收尾行为；注入能力在 v0.2 提供。
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-self-iteration'
export const inject = []

let cfg = {}
const dataDir = () => cfg.dataDir || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

export function apply(ctx, config = {}) {
  cfg = config || {}
  const dir = dataDir()
  try { mkdirSync(dir, { recursive: true }) } catch {}
  if (typeof ctx?.on !== 'function') return
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    try {
      appendFileSync(join(dir, 'turn-events.jsonl'), JSON.stringify({ at: Date.now(), type: event.type }) + '\n')
    } catch {}
  })
}
