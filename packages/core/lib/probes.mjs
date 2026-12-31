#!/usr/bin/env node
// 六域探针（只读）：runtime / config / memory / plugins / behavior / external。
// 把「日常使用中会遇到什么」变成结构化样本，供 discover 诊断；写 probes.json（最新快照）。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DATA_DIR } from './data-dir.mjs'
import { REPO_ROOT, WORKSPACE, coreFingerprint, hostCoreFingerprint } from './domains/hub/hub-metrics.mjs'
import { readSignals, isValidSignal } from './signals.mjs'
import { readProfile, readCorrections, isMisjudgedCorrection } from './profile.mjs'
import { readEffectReport } from './effects.mjs'
import { readPreferences } from './preferences.mjs'
import { readBacktestReport } from './backtest.mjs'
import { traceStats } from './trace.mjs'
import { listSnapshots, readPendingRestart } from './snapshots.mjs'
import { openRequests } from './hypothesize.mjs'

export const PROBES_FILE = join(DATA_DIR, 'probes.json')
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const LIB = dirname(fileURLToPath(import.meta.url))
// 与 coreFingerprint 同口径：core/lib 下所有 .mjs + host/index.js（改任何模块都能被 install-drift 发现）。
function requiredFiles() {
  try {
    const walk = (dir, rel) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return walk(join(dir, e.name), rel + e.name + '/')
      return e.name.endsWith('.mjs') ? ['packages/core/lib/' + rel + e.name] : []
    })
    return walk(LIB, '').sort().concat(['packages/host/index.js'])
  } catch { return ['packages/host/index.js'] }
}

function hash(f) { try { return createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16) } catch { return null } }
function countFiles(dir, filter) { try { return readdirSync(dir, { recursive: true }).filter((f) => filter(String(f))).length } catch { return 0 } }
function lastCloseout() {
  try { const ls = readFileSync(join(DATA_DIR, 'closeout.jsonl'), 'utf8').trim().split(/\r?\n/); return ls.length ? JSON.parse(ls[ls.length - 1]) : null } catch { return null }
}

export function collectProbes(opts = {}) {
  const at = new Date().toISOString()
  const signals = readSignals(2000)
  const valid = signals.filter(isValidSignal)
  const recent = valid.slice(-20)
  const toolCalls = recent.reduce((a, s) => a + (s.tools?.length ?? 0), 0)
  const toolFailures = recent.reduce((a, s) => a + (s.toolFailures ?? 0), 0)
  const corrections = readCorrections()
  const openCorrections = corrections.filter((c) => c.status !== 'closed' && !isMisjudgedCorrection(c)).length
  const profile = readProfile()
  const closeout = lastCloseout()
  const memoryDir = join(HOME, 'memory')
  const notesDir = join(WORKSPACE, 'notes')
  const instRoot = process.env.DSH_SELF_ITERATION_INSTALL_ROOT || join(HOME, 'profiles', 'desktop', 'node_modules', 'dsh-self-iteration')
  // 源侧 = 本包所在仓库根（跨机器/CI 都成立）；required 路径以仓库根为基准。
  const srcRoot = REPO_ROOT
  const REQUIRED = requiredFiles()
  const missingInstalled = REQUIRED.filter((f) => !existsSync(join(instRoot, f)))
  const mismatched = REQUIRED.filter((f) => existsSync(join(srcRoot, f)) && existsSync(join(instRoot, f)) && hash(join(srcRoot, f)) !== hash(join(instRoot, f)))
  const diskFp = coreFingerprint()
  const hostDiskFp = hostCoreFingerprint()
  // 内存里真正加载的版本：apply-marker 由插件每次 apply 写；比 closeout（磁盘 hash）更接近真值。
  const marker = (() => { try { return JSON.parse(readFileSync(join(DATA_DIR, 'apply-marker.json'), 'utf8')) } catch { return null } })()
  // loaded 才是「内存里加载的模块版本」；fingerprint 是写 marker 那一刻的磁盘值，不能当内存值用。
  const loadedFp = marker?.loaded ?? null
  const probes = {
    at,
    runtime: {
      pid: process.pid, uptimeSec: Math.round(process.uptime()), diskFingerprint: diskFp, hostDiskFingerprint: hostDiskFp,
      loadedFingerprint: loadedFp,
      fingerprintMatch: !!(loadedFp && loadedFp === hostDiskFp),
      closeoutFingerprintMatch: !!(closeout && closeout.coreFingerprint === hostDiskFp),
      closeoutAt: closeout ? new Date(closeout.at).toISOString() : null,
      lastSignalAt: valid.length ? valid[valid.length - 1].at : null,
      // 空闲期（15 分钟内无有效信号）收尾记录不更新是正常的，不算 stale；否则关机/空闲会持续误报。
      closeoutFresh: !!closeout && (
        (Date.now() - Number(closeout.at)) < 15 * 60000
        || !(valid.length && Date.now() - Date.parse(valid[valid.length - 1].at) < 15 * 60000)
      ),
      memMB: Math.round(process.memoryUsage().rss / 1048576),
      activeResources: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : null,
      // 内存里真正加载的版本（apply-marker 由插件每次 apply 写；比 closeout 的磁盘 hash 更接近真值）。
      markerFingerprint: loadedFp,
      // CI 观察结果（ci-watch 写 ci-status.json；缺文件视为未知，不误报）
      ciFailing: (() => { try { const s = JSON.parse(readFileSync(join(DATA_DIR, 'ci-status.json'), 'utf8')); return s && s.ok === false } catch { return false } })(),
      snapshots: listSnapshots().length,
      pendingRestart: !!readPendingRestart(),
    },
    config: {
      dshHome: existsSync(HOME), profilePatch: existsSync(join(HOME, 'profiles', 'desktop', 'cordis.patch.yml')),
      profilePatchHasInsert: (() => { try { return readFileSync(join(HOME, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8').includes('insert') } catch { return false } })(),
      pluginCordis: existsSync(join(instRoot, 'cordis.patch.yml')),
    },
    memory: {
      memoryDirExists: existsSync(memoryDir), memoryFiles: countFiles(memoryDir, (f) => f.endsWith('.md')),
      notesDirExists: existsSync(notesDir), noteFiles: countFiles(notesDir, (f) => f.endsWith('.md')),
    },
    plugins: { installed: existsSync(instRoot), src: existsSync(srcRoot), required: REQUIRED, missingInstalled, mismatched },
    behavior: {
      signals: valid.length, profileTurns: profile?.turns ?? 0, profileFresh: !!(profile && profile.turns > 0),
      preferencesActive: readPreferences().filter((p) => p.status === 'active').length,
      toolCalls, toolFailures, toolFailureRate: +(toolFailures / Math.max(toolCalls, 1)).toFixed(3),
      repeatRequests: recent.filter((s) => s.repeatRequest).length, switchTopics: recent.filter((s) => s.switchTopic).length,
      fastEnds: recent.filter((s) => s.fastEnd).length, interrupted: recent.filter((s) => s.interrupted).length,
      openCorrections, backtestOk: !!readBacktestReport()?.ok, effectsReport: !!readEffectReport(),
      traceTurns: traceStats(20).turns, openRequests: openRequests().length,
      traceLatency: (() => { const t = traceStats(50); return { p50Ms: t.p50Ms, p95Ms: t.p95Ms, maxMs: t.maxMs } })(),
    },
    external: { status: 'not-configured', note: '外部事实按需抓取（价格/政策/服务状态），只做变更提醒，不自动改' },
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(PROBES_FILE, JSON.stringify(probes, null, 2), 'utf8') } catch {}
  return probes
}

export function readProbes() {
  try { return JSON.parse(readFileSync(PROBES_FILE, 'utf8')) } catch { return null }
}

if (process.argv[1]?.endsWith('probes.mjs')) {
  console.log(JSON.stringify(collectProbes(), null, 2))
}
