#!/usr/bin/env node
// 撤销通道（口径已定 2026-12-31）：快照回滚、解除拉黑、规则状态回退，全部留痕。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { listSnapshots, restore } from './snapshots.mjs'

export const BLACKLIST = join(DATA_DIR, 'repair-blacklist.json')
export const RULE_CANDIDATES = join(DATA_DIR, 'rule-candidates.jsonl')
export const UNDO_LOG = join(DATA_DIR, 'undo-log.jsonl')

const nowIso = () => new Date().toISOString()
const rows = (f) => { try { return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
export function listUndoOptions({ snapshots = 5 } = {}) {
  const bl = (() => { try { return JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? [] } catch { return [] } })()
  const rules = rows(RULE_CANDIDATES).map((r) => ({ id: r.id, status: r.status ?? 'pending', rule: r.rule ?? r.text?.slice(0, 40) ?? '' }))
  return { snapshots: listSnapshots().slice(-snapshots).map((s) => ({ id: s.id, at: s.at, kind: s.kind, label: s.label })), blacklist: bl, rules }
}

export function undoSnapshot(id) {
  const r = restore(id)
  appendUndo({ action: 'restore', id, ok: !!r.ok })
  return r
}

export function unblacklist(candidateId) {
  let ids = []
  try { ids = JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? [] } catch {}
  if (!ids.includes(candidateId)) return { ok: false, reason: 'not-blacklisted', id: candidateId }
  ids = ids.filter((x) => x !== candidateId)
  writeFileSync(BLACKLIST, JSON.stringify({ ids, at: nowIso() }, null, 2), 'utf8')
  appendUndo({ action: 'unblacklist', id: candidateId, ok: true })
  return { ok: true, id: candidateId, remaining: ids.length }
}

export function restoreRule(ruleId, status = 'approved') {
  const all = rows(RULE_CANDIDATES)
  const rec = all.find((r) => r.id === ruleId)
  if (!rec) return { ok: false, reason: 'rule-not-found', id: ruleId }
  rec.status = status
  rec.undoAt = nowIso()
  writeFileSync(RULE_CANDIDATES, all.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  appendUndo({ action: 'rule-status', id: ruleId, status, ok: true })
  return { ok: true, id: ruleId, status }
}

function appendUndo(rec) {
  try { writeFileSync(UNDO_LOG, JSON.stringify({ at: nowIso(), ...rec }) + '\n', { flag: 'a' }) } catch {}
}

if (process.argv[1]?.endsWith('undo.mjs')) {
  const a = process.argv.slice(2)
  if (!a.length || a[0] === '--list') console.log(JSON.stringify(listUndoOptions(), null, 2))
  else if (a[0] === '--snapshot') console.log(JSON.stringify(undoSnapshot(a[1]), null, 2))
  else if (a[0] === '--unblacklist') console.log(JSON.stringify(unblacklist(a[1]), null, 2))
  else if (a[0] === '--rule') console.log(JSON.stringify(restoreRule(a[1], a[3] ?? 'approved'), null, 2))
  else console.log('usage: undo.mjs --list | --snapshot <id> | --unblacklist <candId> | --rule <id> --status <s>')
}
