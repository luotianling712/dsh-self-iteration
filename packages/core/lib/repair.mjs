#!/usr/bin/env node
// E 阶段（v4.1）：代码修补的准入流程——影子副本 → 语法/检查验证 → 写生产副本 → 标记待重启 → 启动自检失败自动回滚。
// 准入硬条件：改动前快照、影子验证、至少一条可复跑检查（调用方传入 checks）、有回滚点。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { snapshot, restore, writePendingRestart, readPendingRestart, clearPendingRestart } from './snapshots.mjs'
import { runChecks } from './hypothesize.mjs'
import { recordAdjudication } from './adjudication.mjs'

export const SANDBOX = join(DATA_DIR, 'sandbox')
export const REPAIRS = join(DATA_DIR, 'repairs.jsonl')
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10)

function appendRepair(obj) { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(REPAIRS, JSON.stringify(obj) + '\n', 'utf8') }

function checkSyntax(file) {
  try { execFileSync(process.execPath, ['--check', file], { stdio: 'ignore' }); return { ok: true } } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 160) } }
}

/** 影子修补。content 为改好后的完整文件内容；checks 为 checks.jsonl 里的 id 列表（必须至少一条）。 */
export function startPatch({ file, content, label = '', checks = [] } = {}) {
  const target = String(file)
  if (!existsSync(target)) return { ok: false, stage: 'target-missing', file: target }
  // 判据门限单源永不自动改（口径 2026-12-31）：改坏会失去判断基准。
  if (/severity\.mjs$|benchmark\.mjs$|criteria-dsl\.mjs$/.test(target)) {
    recordAdjudication({ kind: 'code-patch', subject: target, verdict: 'reject', reason: 'forbidden-target', gates: [{ id: 'P1', pass: false, note: '判据门限单源不自动改，需人工确认' }] })
    return { ok: false, stage: 'forbidden-target', file: target, reason: '判据门限单源不自动改，需人工确认' }
  }
  if (!checks.length) {
    recordAdjudication({ kind: 'code-patch', subject: target, verdict: 'reject', reason: 'no-check', gates: [{ id: 'P2', pass: false, note: '无可用检查' }] })
    return { ok: false, stage: 'no-check', reason: 'v4.1 要求每次修补至少配一条可复跑检查' }
  }
  const id = 'patch-' + hash(target + Date.now())
  const snap = snapshot({ kind: 'code', files: [target], label: label || 'patch', meta: { patch: id, checks } })
  const dir = join(SANDBOX, id)
  mkdirSync(dir, { recursive: true })
  const shadow = join(dir, basename(target))
  writeFileSync(shadow, String(content), 'utf8')
  const syntax = checkSyntax(shadow)
  if (!syntax.ok) {
    rmSync(dir, { recursive: true, force: true })
    appendRepair({ at: new Date().toISOString(), id, stage: 'shadow-syntax', ok: false, error: syntax.error, shadow })
    recordAdjudication({ kind: 'code-patch', subject: `${id}:${basename(target)}`, verdict: 'reject', reason: 'shadow-syntax', gates: [{ id: 'P3', pass: false, note: '影子语法检查失败' }] })
    return { ok: false, stage: 'shadow-syntax', error: syntax.error, id, snapshotId: snap.id }
  }
  let checkResult = { total: 0, passed: 0, failed: 0, results: [] }
  for (const cid of checks) {
    const r = runChecks({ only: cid })
    checkResult.total += r.total; checkResult.passed += r.passed; checkResult.failed += r.failed; checkResult.results.push(...r.results)
  }
  if (checkResult.failed > 0) {
    appendRepair({ at: new Date().toISOString(), id, stage: 'checks-failed', ok: false, snapshotId: snap.id, checkResult })
    recordAdjudication({ kind: 'code-patch', subject: `${id}:${basename(target)}`, verdict: 'reject', reason: 'checks-failed', gates: [{ id: 'P4', pass: false, note: `检查失败 ${checkResult.failed}/${checkResult.total}` }] })
    return { ok: false, stage: 'checks-failed', checkResult, id, snapshotId: snap.id }
  }
  copyFileSync(shadow, target)
  writePendingRestart({ patchId: id, snapshotId: snap.id, file: target, label, checks, at: new Date().toISOString() })
  appendRepair({ at: new Date().toISOString(), id, stage: 'written-pending-restart', ok: true, snapshotId: snap.id, file: target, checks, checkResult })
  recordAdjudication({ kind: 'code-patch', subject: `${id}:${basename(target)}`, verdict: 'approve', reason: 'shadow-checks-passed', gates: [
    { id: 'P1', pass: true, note: '非判据门限单源' }, { id: 'P2', pass: true, note: `checks=${checks.join(',')}` },
    { id: 'P3', pass: true, note: '影子语法通过' }, { id: 'P4', pass: true, note: `全部检查通过 ${checkResult.passed}/${checkResult.total}` },
    { id: 'P5', pass: true, note: `快照回滚点 ${snap.id}` },
  ] })
  return { ok: true, stage: 'written-pending-restart', id, snapshotId: snap.id, file: target, pendingRestart: true }
}

/** 启动自检：若有未生效改动，校验目标文件 + 跑检查；失败回滚。 */
export function verifyPendingRestart() {
  const pending = readPendingRestart()
  if (!pending) return { pending: false }
  const syntax = checkSyntax(pending.file)
  let ok = syntax.ok
  let detail = syntax.error ?? 'ok'
  if (ok && pending.checks?.length) {
    let failed = 0
    let passed = 0
    for (const cid of pending.checks) {
      const r = runChecks({ only: cid })
      failed += r.failed
      passed += r.passed
    }
    ok = failed === 0
    detail = `checks passed=${passed} failed=${failed}`
  }
  if (!ok) {
    const r = restore(pending.snapshotId)
    clearPendingRestart()
    appendRepair({ at: new Date().toISOString(), patchId: pending.patchId, stage: 'startup-verify-failed', ok: false, rolledBack: true, restore: r, detail })
    return { pending: true, verified: false, rolledBack: true, detail }
  }
  clearPendingRestart()
  appendRepair({ at: new Date().toISOString(), patchId: pending.patchId, stage: 'startup-verified', ok: true, detail })
  return { pending: true, verified: true, rolledBack: false, detail }
}

export function readRepairs() {
  try { return readFileSync(REPAIRS, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}

if (process.argv[1]?.endsWith('repair.mjs')) {
  const cmd = process.argv[2] || 'pending'
  if (cmd === 'pending') console.log(JSON.stringify(readPendingRestart(), null, 2))
  else if (cmd === 'verify') console.log(JSON.stringify(verifyPendingRestart(), null, 2))
  else if (cmd === 'list') console.log(JSON.stringify(readRepairs().slice(-10), null, 2))
  else console.log('usage: repair.mjs pending|verify|list')
}
