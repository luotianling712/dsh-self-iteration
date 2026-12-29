#!/usr/bin/env node
// 基线指标采集单源：发布门（hub-baseline-check）与失败模式探测器（failure-pattern-probes）共用同一套采集口径，
// 避免两处各自的解析正则漂移（S-014 类问题的根治）。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
export const MEMDIR = join(homedir(), '.dsh', 'memory')
export const AUDIT = join(MEMDIR, 'audit.jsonl')
export const AUTO_LOG = join(MEMDIR, '_user', 'auto-write-debug.log')
export const TRIAGE = join(WORKSPACE, 'tools', 'plugin-issue-triage.mjs')
export const LINT = join(WORKSPACE, 'tools', 'memory-lint.mjs')
export const LEDGER = join(WORKSPACE, 'logs', 'plugin-runtime-issues.md')

export function pct(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor((s.length - 1) * p)]
}

export function readJsonl(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter(Boolean)
}

export function runLint() {
  let out = ''
  try { out = execFileSync(process.execPath, [LINT], { cwd: WORKSPACE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) { out = (err.stdout ?? '') + (err.stderr ?? '') }
  const idx = /索引 (\d+) B/.exec(out)
  const errs = /错误 (\d+)(?: 项|:)/.exec(out)
  const warns = /警告 (\d+)/.exec(out)
  const simStart = out.indexOf('-- 高相似对')
  const simCount = simStart < 0 ? 0 : out.slice(simStart).split(/\r?\n/).filter((l) => /containment \d/.test(l)).length
  return {
    indexBytes: idx ? +idx[1] : null,
    indexChars: /（上限 \d+ B、(\d+) 字）/.exec(out)?.[1] ?? null,
    lintErrors: errs ? +errs[1] : null,
    lintWarnings: warns ? +warns[1] : null,
    highSimilar: simCount,
    rawTail: out.split(/\r?\n/).slice(0, 8).join('\n'),
  }
}

export function runTriage() {
  const out = execFileSync(process.execPath, [TRIAGE, '--json'], { cwd: WORKSPACE, encoding: 'utf8' })
  return JSON.parse(out)
}

export function collectLogs() {
  if (!existsSync(AUTO_LOG)) {
    return { startCount: 0, promptCharsLast20Median: 0, writtenErrors: 0, writtenMaxTokens: 0 }
  }
  const events = readJsonl(AUTO_LOG)
  const lines = events.length ? null : readFileSync(AUTO_LOG, 'utf8').split(/\r?\n/)
  const starts = (lines ?? []).map((l) => /^\S+ start (\{.*\})$/.exec(l)).filter(Boolean).map((m) => JSON.parse(m[1]))
  const promptChars = starts.map((x) => x.promptChars).filter(Number.isFinite)
  const written = (lines ?? []).map((l) => /^\S+ written (\{.*\})$/.exec(l)).filter(Boolean).map((m) => JSON.parse(m[1]))
  return {
    startCount: starts.length,
    promptCharsLast20Median: pct(promptChars.slice(-20), 0.5),
    writtenErrors: written.filter((x) => x.errors?.length > 0).length,
    writtenMaxTokens: written.filter((x) => x.finishKind === 'max-tokens').length,
  }
}

export function sha256(file) {
  return createHash('sha256').update(readFileSync(file, 'utf8')).digest('hex')
}
