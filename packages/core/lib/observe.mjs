#!/usr/bin/env node
// 观察窗口（v4.1 E/G）：修复后 N 轮内同一候选是否复现；复现记反例并拉黑，到期无复现记 verified。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { reproCheck } from './diagnose.mjs'

export const OBSERVATIONS = join(DATA_DIR, 'observations.jsonl')
export const BLACKLIST = join(DATA_DIR, 'repair-blacklist.json')
const REFLECTIONS = join(DATA_DIR, 'reflections.jsonl')

const nowIso = () => new Date().toISOString()
const rows = (f) => {
  try {
    return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}
const hash = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return (h >>> 0).toString(16) }

export function readObservations() { return rows(OBSERVATIONS) }

export function startObservation({ candidateId, fixer = '', turns = 5, at = nowIso() } = {}) {
  const rec = { id: 'obs-' + hash(candidateId + at), at, candidateId, fixer, turnsLeft: turns, status: 'observing' }
  mkdirSync(DATA_DIR, { recursive: true })
  appendFileSync(OBSERVATIONS, JSON.stringify(rec) + '\n', 'utf8')
  return rec
}

export function isBlacklisted(candidateId) {
  try { return (JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? []).includes(candidateId) } catch { return false }
}
function blacklist(candidateId) {
  let ids = []
  try { ids = JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? [] } catch {}
  if (!ids.includes(candidateId)) ids.push(candidateId)
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(BLACKLIST, JSON.stringify({ ids, at: nowIso() }, null, 2), 'utf8')
}

/** 每轮（节流）推进观察窗口：复现 → repeated+黑名单+反例；到期 → verified/unverifiable。 */
export function tickObservations() {
  const list = readObservations()
  const repeated = []
  const verified = []
  const unverifiable = []
  let changed = false
  for (const o of list) {
    if (o.status !== 'observing') continue
    let r = { present: null }
    try { r = reproCheck(o.candidateId) } catch {}
    if (r.present === true) {
      o.status = 'repeated'
      o.repeatedAt = nowIso()
      blacklist(o.candidateId)
      repeated.push(o.candidateId)
      changed = true
      try { appendFileSync(REFLECTIONS, JSON.stringify({ at: nowIso(), topic: 'observe:' + o.candidateId, cause: '问题在观察窗口内复现', lesson: `修复 ${o.fixer || o.candidateId} 无效，已拉黑不再自动修`, nextTime: '换诊断假设或人工复核' }) + '\n', 'utf8') } catch {}
      continue
    }
    o.turnsLeft = (o.turnsLeft ?? 0) - 1
    if (o.turnsLeft <= 0) {
      o.status = r.present === false ? 'verified' : 'unverifiable'
      if (o.status === 'verified') verified.push(o.candidateId)
      else unverifiable.push(o.candidateId)
    }
    changed = true
  }
  if (changed) { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(OBSERVATIONS, list.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8') }
  return {
    total: list.length,
    observing: list.filter((o) => o.status === 'observing').length,
    repeated,
    verified,
    unverifiable,
    blacklisted: (() => { try { return JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? [] } catch { return [] } })(),
  }
}

if (process.argv[1]?.endsWith('observe.mjs')) {
  console.log(JSON.stringify({ observations: readObservations(), blacklisted: (() => { try { return JSON.parse(readFileSync(BLACKLIST, 'utf8')).ids ?? [] } catch { return [] } })() }, null, 2))
}
