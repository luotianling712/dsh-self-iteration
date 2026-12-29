#!/usr/bin/env node
// 停机线恢复流程（总方案第 1 节 / 差距评估）：记录停机原因、显式审阅、resume 写审计，不绕过停机线。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

const LEDGER = join(DATA_DIR, 'recovery.jsonl')
const STOP_LINE = join(DATA_DIR, 'halt-state.json')

export function haltState() {
  if (!existsSync(STOP_LINE)) return { halted: false }
  try { return { halted: true, ...JSON.parse(readFileSync(STOP_LINE, 'utf8')) } } catch { return { halted: true } }
}

export function recoveryAudit() {
  const state = haltState()
  const rows = existsSync(LEDGER)
    ? readFileSync(LEDGER, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    : []
  return {
    ok: !state.halted,
    halted: state.halted,
    reason: state.reason ?? '',
    recoveryRecords: rows.length,
    statement: state.halted
      ? '停机线已触发，需显式审阅并调用 resume 恢复：' + (state.reason || '未记录原因')
      : '未触发停机线，自动注册流程正常',
  }
}

/** 显式恢复：仅当携带 reviewNote 时写审计并清除停机标记，不放宽判据。 */
export function resume(reviewNote, opts = {}) {
  if (!reviewNote || String(reviewNote).trim().length < 8) {
    return { ok: false, problems: ['resume 需要至少 8 字的审阅说明（不可绕过停机线）'] }
  }
  const row = { at: new Date().toISOString(), action: 'resume', reviewNote: String(reviewNote).trim(), prevState: haltState() }
  appendFileSync(LEDGER, JSON.stringify(row) + '\n', 'utf8')
  if (opts.clearHalt !== false && existsSync(STOP_LINE)) {
    writeFileSync(STOP_LINE, JSON.stringify({ halted: false, resumedAt: row.at, reviewNote: row.reviewNote }), 'utf8')
  }
  return { ok: true, row }
}

if (process.argv[1]?.endsWith('recovery.mjs')) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--resume')
  const out = i >= 0 ? resume(args[i + 1]) : recoveryAudit()
  console.log(JSON.stringify(out, null, 2))
  if (!out.ok && i < 0) process.exitCode = 2
}
