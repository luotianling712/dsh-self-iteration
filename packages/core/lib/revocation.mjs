#!/usr/bin/env node
// 可审计撤销通道（自迭代四环的第四环）：锚集隔离 / 判据失效 / 整表回滚 / 误判台账 / 撤销审计。
// 原则：只做「隔离、失效、回滚」，不改判据不放宽锚集；每次撤销留痕可回放，且撤销本身也可被审计。
// 用法：
//   node revocation.mjs --status
//   node revocation.mjs --isolate <id> --reason <说明>   # 锚集隔离：把误判锚样本移出活跃集（留档）
//   node revocation.mjs --retire <id> --reason <说明>    # 判据失效：标 retired，allCriteria 过滤
//   node revocation.mjs --rollback <version>             # 整表回滚到版本快照
//   node revocation.mjs --misjudge <id> [--note <说明>]  # 连续 2 次 false-positive 自动 retire
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { retire, rollback, rollbackEntry, recordMisjudgment } from './anchor-gate.mjs'

const DIR = DATA_DIR
const AUDIT = join(DIR, 'revocations.jsonl')
const ISOLATED = join(DIR, 'isolated-anchors.jsonl')
const ANCHORS = join(DIR, 'anchors', 'probe-anchors.jsonl')

function log(action, detail) {
  mkdirSync(DIR, { recursive: true })
  const row = { at: Date.now(), action, ...detail }
  appendFileSync(AUDIT, JSON.stringify(row) + '\n', 'utf8')
  return row
}

/** 锚集隔离：把指定 probe 的锚样本移出活跃锚集（原行留档），不修改 manifest 之外的期望语义。 */
export function isolateAnchor(id, reason = '') {
  if (!id) return { ok: false, problems: ['缺待隔离锚样本标识'] }
  if (!existsSync(ANCHORS)) return { ok: false, problems: ['锚集文件不存在：' + ANCHORS] }
  const lines = readFileSync(ANCHORS, 'utf8').split(/\r?\n/).filter(Boolean)
  const kept = []
  const moved = []
  for (const line of lines) {
    let r
    try { r = JSON.parse(line) } catch { kept.push(line); continue }
    if (r.name === id || r.probe === id) moved.push({ ...r, isolatedAt: new Date().toISOString(), reason })
    else kept.push(line)
  }
  if (!moved.length) return { ok: false, problems: ['锚集里没有该样本：' + id] }
  writeFileSync(ISOLATED, moved.map((r) => JSON.stringify(r)).join('\n') + '\n', { flag: 'a' })
  writeFileSync(ANCHORS, kept.join('\n') + '\n', 'utf8')
  const manifestPath = join(DIR, 'anchors', 'manifest.json')
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {}
  const text = kept.join('\n') + '\n'
  manifest.isolatedCount = (manifest.isolatedCount ?? 0) + moved.length
  manifest.sha256 = createHash('sha256').update(text).digest('hex')
  manifest.count = kept.length
  manifest.lastIsolatedAt = new Date().toISOString()
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  log('isolate-anchor', { id, count: moved.length, reason, newHash: manifest.sha256 })
  return { ok: true, id, count: moved.length, remaining: kept.length, manifestHash: manifest.sha256 }
}

export function revoke(kind, id, reason = '') {
  let r
  if (kind === 'retire') r = retire(id, reason)
  else if (kind === 'rollback-entry') r = rollbackEntry(id)
  else if (kind === 'rollback') r = rollback(Number(id))
  else if (kind === 'misjudge') r = recordMisjudgment(id, 'false-positive', reason)
  else return { ok: false, problems: ['未知撤销类型：' + kind] }
  log(kind, { id, reason, result: r })
  return r
}

export function status() {
  const rows = existsSync(AUDIT) ? readFileSync(AUDIT, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : []
  const isolated = existsSync(ISOLATED) ? readFileSync(ISOLATED, 'utf8').split(/\r?\n/).filter(Boolean).length : 0
  return { ok: true, revocations: rows.length, isolatedAnchors: isolated, recent: rows.slice(-5) }
}

async function main() {
  const args = process.argv.slice(2)
  const val = (f, d = '') => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d }
  let out
  if (args.includes('--status')) out = status()
  else if (args.includes('--isolate')) out = await isolateAnchor(val('--isolate'), val('--reason'))
  else if (args.includes('--retire')) out = revoke('retire', val('--retire'), val('--reason'))
  else if (args.includes('--rollback-entry')) out = revoke('rollback-entry', val('--rollback-entry'), val('--reason'))
  else if (args.includes('--rollback')) out = revoke('rollback', val('--rollback'), val('--reason'))
  else if (args.includes('--misjudge')) out = revoke('misjudge', val('--misjudge'), val('--note'))
  else { console.error('用法：--status | --isolate <id> | --retire <id> | --rollback-entry <id> | --rollback <version> | --misjudge <id>'); process.exit(1) }
  console.log(JSON.stringify(out, null, 2))
  if (!out.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('revocation.mjs')) main()
