#!/usr/bin/env node
// G6 外部事实：只按配置监控 URL（默认空配置、不联网），抓快照、比对哈希、记录变更，只提醒不改任何东西。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const TARGETS_FILE = join(DATA_DIR, 'external-targets.json')
export const FACTS_FILE = join(DATA_DIR, 'external-facts.jsonl')
export const STATE_FILE = join(DATA_DIR, 'external-state.json')

export function readTargets() {
  try { return JSON.parse(readFileSync(TARGETS_FILE, 'utf8')) } catch { return [] }
}
export function readExternalState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}

/** 抓取每个目标并比对哈希；返回变更清单（无配置时直接返回 no-targets，不联网）。 */
export async function checkExternal({ fetchImpl = globalThis.fetch, targets = readTargets(), now = new Date().toISOString() } = {}) {
  if (!targets.length) return { targets: 0, changes: [], note: 'no-targets' }
  const state = readExternalState()
  const changes = []
  for (const t of targets) {
    try {
      const res = await fetchImpl(t.url, { redirect: 'follow' })
      if (!res.ok) { changes.push({ id: t.id, url: t.url, status: 'fetch-error', http: res.status }); continue }
      const body = await res.text()
      const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
      const prev = state[t.id]?.hash
      const changed = !!prev && prev !== hash
      state[t.id] = { hash, at: now }
      mkdirSync(DATA_DIR, { recursive: true })
      appendFileSync(FACTS_FILE, JSON.stringify({ at: now, id: t.id, url: t.url, hash, changed, bytes: body.length }) + '\n', 'utf8')
      if (changed) changes.push({ id: t.id, url: t.url, changed: true })
    } catch (e) {
      changes.push({ id: t.id, url: t.url, status: 'fetch-failed', error: String((e && e.message) || e).slice(0, 120) })
    }
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8') } catch {}
  return { targets: targets.length, changes, note: changes.length ? 'changes-detected' : 'no-change' }
}

export function readFacts(limit = 50) {
  try {
    return readFileSync(FACTS_FILE, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).slice(-limit)
  } catch { return [] }
}

if (process.argv[1]?.endsWith('external.mjs')) {
  checkExternal().then((r) => console.log(JSON.stringify(r, null, 2))).catch((e) => { console.error(String((e && e.message) || e)); process.exitCode = 1 })
}
