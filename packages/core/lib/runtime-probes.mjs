#!/usr/bin/env node
// 运行域只读探针：代理/TUN/插件进程/DSH 进程/运行时数据目录，异常写 runtime-probes.jsonl。
// 只读探测，不自动重启/改配置；advisory 起，稳定后再升 blocking（总方案第 3 节）。
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, parse } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { detectCapabilities } from './runtime-capabilities.mjs'

const REPORT = join(DATA_DIR, 'runtime-probes.jsonl')

function pgrep(pattern) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${pattern}' } | Select-Object -ExpandProperty ProcessName`],
    { encoding: 'utf8', timeout: 4000 })
    return out.trim().split(/\r?\n/).filter(Boolean)
  } catch { return [] }
}

function probePort(port) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Measure-Object).Count`],
    { encoding: 'utf8', timeout: 4000 })
    return Number(out.trim()) > 0
  } catch { return false }
}

export function runRuntimeProbes(opts = {}) {
  const caps = opts.caps ?? detectCapabilities()
  const home = homedir()
  const dshHome = process.env.DSH_HOME || join(home, '.dsh')
  const checks = []
  const add = (name, ok, detail, available = true) => checks.push({ name, ok, detail, available })

  // 1. 自迭代数据目录可写性（核心，与记忆中枢无关）
  let dataWritable = false
  try { mkdirSync(DATA_DIR, { recursive: true }); dataWritable = true } catch {}
  add('dataDirWritable', dataWritable, DATA_DIR)

  // 2. DSH 宿主进程（仅在 Windows + 有 DSH_HOME 时）
  const isWin = process.platform === 'win32'
  const dshProc = isWin ? pgrep('DeepSeek|dsh|electron') : []
  add('hostProcess', dshProc.length > 0, dshProc.length ? dshProc.slice(0, 3).join(',') : '未检测到 DSH 进程', isWin && caps.hostSchedule)

  // 3. 代理/TUN 端口（能力分流：由 DSH_HOME 真实盘符或 CLASH_VERGE_DIR 推导，不写死盘符）
  const clashDir = process.env.CLASH_VERGE_DIR || (isWin ? join(parse(dshHome).root, 'Clash Verge') : '')
  const hasClash = !!clashDir && existsSync(clashDir)
  const proxyPort = hasClash ? probePort(7897) : null
  add('proxyPort', proxyPort !== false, proxyPort ? '7897 LISTEN' : '7897 未监听', hasClash)

  // 4. 插件进程（自检插件自身无需独立进程，记录当前 node 与安装副本存在性）
  const installed = existsSync(join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', 'dsh-self-iteration'))
  add('installedCopy', installed, installed ? 'installed' : 'not installed', caps.hostSchedule || installed)

  const active = checks.filter((c) => c.available)
  const problems = active.filter((c) => !c.ok)
  const result = {
    ok: problems.length === 0,
    checkedAt: new Date().toISOString(),
    active: active.length,
    skipped: checks.length - active.length,
    problems: problems.map((c) => c.name + ': ' + c.detail),
    checks,
    severity: 'advisory',
  }
  if (opts.persist !== false) {
    mkdirSync(DATA_DIR, { recursive: true })
    appendFileSync(REPORT, JSON.stringify(result) + '\n', 'utf8')
  }
  return result
}

if (process.argv[1]?.endsWith('runtime-probes.mjs')) {
  const r = runRuntimeProbes()
  console.log(JSON.stringify(r, null, 2))
}
