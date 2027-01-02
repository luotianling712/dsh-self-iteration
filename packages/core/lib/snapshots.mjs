#!/usr/bin/env node
// A 阶段（v4.1）：全量快照与回滚（代码/配置/数据），外加崩溃标记与启动自愈点。
// 设计要点：改动前先快照；恢复用文件副本写回（不用 git checkout，避免丢掉未提交改动）；
// 崩溃检测靠 boot/clean 标记，启动时若发现上个进程没留 clean 且存在未生效改动，自动回滚。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const SNAPSHOTS_DIR = join(DATA_DIR, 'snapshots')
export const INDEX = join(SNAPSHOTS_DIR, 'index.jsonl')
export const WATCHDOG = join(DATA_DIR, 'watchdog.jsonl')
export const PENDING = join(DATA_DIR, 'pending-restart.json')

const nowIso = () => new Date().toISOString()
const hashOf = (f) => {
  try { return createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16) } catch { return null }
}
const abs = (p) => (isAbsolute(String(p)) ? String(p) : join(DATA_DIR, String(p)))
const rows = (f) => {
  try {
    return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}

export function listSnapshots() {
  return rows(INDEX).filter((r) => r.action === 'snapshot')
}

/** 快照一组文件；返回快照 id，可供 restore 与 pending-restart 引用。 */
export function snapshot({ kind = 'data', files = [], label = '', meta = {} } = {}) {
  const at = nowIso()
  const id = at.replace(/[:.]/g, '-') + '-' + kind
  const dir = join(SNAPSHOTS_DIR, id)
  mkdirSync(dir, { recursive: true })
  const entries = []
  files.forEach((file, i) => {
    const path = abs(file)
    if (!existsSync(path)) { entries.push({ path, existed: false }); return }
    const dst = join(dir, `${i}-${basename(path)}`)
    copyFileSync(path, dst)
    entries.push({ path, existed: true, dst, hash: hashOf(path), size: statSync(path).size })
  })
  const rec = { action: 'snapshot', id, at, kind, label, meta, entries }
  appendFileSync(INDEX, JSON.stringify(rec) + '\n', 'utf8')
  return { id, at, kind, files: entries.length }
}

/** 回滚到某个快照：存在的文件写回，原本不存在的文件删除。回滚动作本身也留痕。 */
export function restore(id) {
  const rec = rows(INDEX).find((r) => r.action === 'snapshot' && r.id === id)
  if (!rec) return { ok: false, error: 'snapshot-not-found', id }
  let restored = 0
  let removed = 0
  for (const e of rec.entries) {
    if (e.existed && e.dst && existsSync(e.dst)) {
      mkdirSync(dirname(e.path), { recursive: true })
      copyFileSync(e.dst, e.path)
      restored += 1
    } else if (!e.existed) {
      try { rmSync(e.path, { force: true }); removed += 1 } catch {}
    }
  }
  appendFileSync(INDEX, JSON.stringify({ action: 'restore', at: nowIso(), id, restored, removed }) + '\n', 'utf8')
  return { ok: true, id, restored, removed }
}

export function markBoot(pid = process.pid) {
  try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(WATCHDOG, JSON.stringify({ action: 'boot', at: nowIso(), pid }) + '\n', 'utf8') } catch {}
}
export function markClean() {
  try { appendFileSync(WATCHDOG, JSON.stringify({ action: 'clean', at: nowIso(), pid: process.pid }) + '\n', 'utf8') } catch {}
}

/** 启动自检：上个进程 boot 后没有 clean = 崩溃；若有未生效改动，回滚到其快照。 */
export function crashRecover() {
  const log = rows(WATCHDOG)
  const lastBoot = log.filter((r) => r.action === 'boot').pop()
  if (!lastBoot) return { crashed: false, recovered: false }
  const cleaned = log.some((r) => r.action === 'clean' && r.at >= lastBoot.at)
  if (cleaned) return { crashed: false, recovered: false }
  // 同一进程内 set_plugin 关→开是热重载，不是崩溃：旧 boot 后没有 clean 不代表进程死过。
  // 不做这一步会把刚写入的待生效补丁当崩溃前改动回滚，热重载永远加载不到补丁。
  if (lastBoot.pid === process.pid) return { crashed: false, recovered: false }
  const pending = readPendingRestart()
  if (pending?.snapshotId) {
    const r = restore(pending.snapshotId)
    clearPendingRestart()
    try { appendFileSync(WATCHDOG, JSON.stringify({ action: 'rollback-after-crash', at: nowIso(), snapshotId: pending.snapshotId, ok: r.ok }) + '\n', 'utf8') } catch {}
    return { crashed: true, recovered: !!r.ok, snapshotId: pending.snapshotId }
  }
  return { crashed: true, recovered: false }
}

export function writePendingRestart(info) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(PENDING, JSON.stringify({ ...info, at: nowIso() }, null, 2), 'utf8')
  return PENDING
}
export function readPendingRestart() {
  try { return JSON.parse(readFileSync(PENDING, 'utf8')) } catch { return null }
}
export function clearPendingRestart() {
  try { rmSync(PENDING, { force: true }) } catch {}
}

if (process.argv[1]?.endsWith('snapshots.mjs')) {
  const cmd = process.argv[2] || 'list'
  if (cmd === 'list') console.log(JSON.stringify(listSnapshots(), null, 2))
  else if (cmd === 'snapshot') console.log(JSON.stringify(snapshot({ kind: 'data', files: process.argv.slice(3), label: 'cli' }), null, 2))
  else if (cmd === 'restore') console.log(JSON.stringify(restore(process.argv[3]), null, 2))
  else if (cmd === 'boot') { const r = crashRecover(); markBoot(); console.log(JSON.stringify(r, null, 2)) }
  else if (cmd === 'clean') { markClean(); console.log('ok') }
  else console.log('usage: snapshots.mjs list|snapshot <files...>|restore <id>|boot|clean')
}
