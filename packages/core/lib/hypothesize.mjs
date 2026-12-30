#!/usr/bin/env node
// C 阶段（v4.1）：假设生成请求 + 新类别登记 + 可复跑检查 + 定期复检。
// 插件内不额外调用模型：由宿主把巡检简报写进 requests.jsonl 并在注入里提示待办；
// 助手（会话模型）读到简报后产出假设，用 registerHypothesis/registerCheck 落盘，runChecks 定期复检。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

// 复检命令行的工作目录：优先 env，其次当前目录，最后回退到项目仓库（避免从工作区根目录跑时找不到 test/*）。
function workdirFor(rel) {
  for (const d of [process.env.DSH_SELF_ITERATION_WORKSPACE, process.cwd(), join(WORKSPACE, 'projects', 'dsh-self-iteration')]) {
    if (d && existsSync(join(d, rel))) return d
  }
  return process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()
}

export const REQUESTS = join(DATA_DIR, 'requests.jsonl')
export const HYPOTHESES = join(DATA_DIR, 'hypotheses.jsonl')
export const CHECKS = join(DATA_DIR, 'checks.jsonl')

const rows = (f) => {
  try {
    return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}
const append = (f, obj) => { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(f, JSON.stringify(obj) + '\n', 'utf8') }
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10)

/** 把探针/轨迹/候选/纠正压成 ≤2000 字的巡检简报（供假设生成，不塞全量数据）。 */
export function buildBrief({ probes = null, traceStats = null, candidates = [], corrections = [] } = {}) {
  const parts = []
  if (probes) {
    parts.push(`runtime: 指纹匹配=${probes.runtime?.fingerprintMatch} 收尾新鲜=${probes.runtime?.closeoutFresh} 装载缺=${probes.plugins?.missingInstalled?.length ?? 0} 不一致=${probes.plugins?.mismatched?.length ?? 0}`)
    parts.push(`behavior: 信号=${probes.behavior?.signals} 工具失败率=${probes.behavior?.toolFailureRate} 重复要求=${probes.behavior?.repeatRequests} 切换=${probes.behavior?.switchTopics} 未闭环纠正=${probes.behavior?.openCorrections}`)
    parts.push(`memory: 记忆文件=${probes.memory?.memoryFiles} 笔记=${probes.memory?.noteFiles} 目录=${probes.memory?.memoryDirExists}`)
  }
  if (traceStats) parts.push(`traces: 轮=${traceStats.turns} 调用=${traceStats.calls} 失败率=${traceStats.failureRate} 重试=${traceStats.retries} 最慢=${traceStats.slowestMs}ms 均步=${traceStats.avgSteps}`)
  for (const c of candidates.slice(0, 5)) parts.push(`候选 ${c.id}(${c.severity}): ${c.title}`)
  for (const c of corrections.slice(-3)) parts.push(`纠正 seq=${c.seq}: ${String(c.snippet ?? c.cue ?? '').slice(0, 60)}`)
  return parts.join('\n').slice(0, 2000)
}

export function requestHypothesis({ brief = '', reason = 'inspection', at = new Date().toISOString() } = {}) {
  const id = 'req-' + hash(brief + at)
  const rec = { id, at, reason, brief, status: 'open' }
  append(REQUESTS, rec)
  return rec
}
export function readRequests() { return rows(REQUESTS) }
export function openRequests() { return readRequests().filter((r) => r.status === 'open') }
export function closeRequest(id, status = 'answered') {
  const all = readRequests()
  const rec = all.find((r) => r.id === id)
  if (!rec) return { ok: false, id }
  rec.status = status
  rec.closedAt = new Date().toISOString()
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(REQUESTS, all.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return { ok: true, id, status }
}

export function registerHypothesis({ phenomenon = '', layer = 'unknown', prediction = '', test = '', source = 'agent', at = new Date().toISOString() } = {}) {
  const id = 'hyp-' + hash(phenomenon + at)
  const rec = { id, at, phenomenon, layer, prediction, test, source, status: 'registered' }
  append(HYPOTHESES, rec)
  return rec
}
export function readHypotheses() { return rows(HYPOTHESES) }

/** 把一次实验挂到假设上（自动实验衔接的证据）。 */
export function attachExperiment(id, experiment = {}) {
  const all = readHypotheses()
  const h = all.find((x) => x.id === id)
  if (!h) return { ok: false, id }
  h.experiment = experiment
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(HYPOTHESES, all.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return { ok: true, id, experiment }
}

export function registerCheck({ type = 'json-threshold', file = '', pointer = '', op = '>=', value = 0, cmd = '', note = '', hypothesis = '' } = {}) {
  const id = 'chk-' + hash(JSON.stringify({ type, file, pointer, op, value, cmd, note }) + Date.now())
  const rec = { id, at: new Date().toISOString(), type, file, pointer, op, value, cmd, note, hypothesis, lastRun: null, lastOk: null }
  append(CHECKS, rec)
  return rec
}
export function readChecks() { return rows(CHECKS) }

function dig(obj, pointer) { return String(pointer).split('.').reduce((o, k) => (o == null ? o : o[k]), obj) }
function compare(a, op, b) {
  switch (op) {
    case '>=': return a >= b
    case '>': return a > b
    case '<=': return a <= b
    case '<': return a < b
    case '==': return a === b
    default: return false
  }
}

/** 复检：json-threshold 读 DATA_DIR 下 json；command 只允许 node packages|tools 前缀（防任意执行）。 */
export function runChecks({ only = null } = {}) {
  const all = readChecks()
  const checks = all.filter((c) => !only || c.id === only)
  const results = []
  for (const c of checks) {
    let ok = false
    let detail = ''
    try {
      if (c.type === 'json-threshold') {
        const p = join(DATA_DIR, c.file)
        const v = dig(JSON.parse(readFileSync(p, 'utf8')), c.pointer)
        ok = compare(v, c.op, c.value)
        detail = `${c.pointer}=${JSON.stringify(v)} ${c.op} ${c.value}`
      } else if (c.type === 'command' && /^node (packages|tools)[\\/]/i.test(c.cmd)) {
        execFileSync(process.execPath, [c.cmd.replace(/^node /, '')], { cwd: workdirFor(c.cmd.replace(/^node /, '')), stdio: 'ignore' })
        ok = true
        detail = 'command exit 0'
      } else if (c.type === 'node-test' && /^test[\\/]/i.test(c.cmd)) {
        execFileSync(process.execPath, ['--test', c.cmd], { cwd: workdirFor(c.cmd), stdio: 'ignore' })
        ok = true
        detail = 'node-test exit 0'
      } else {
        detail = 'unsupported-check'
      }
    } catch (e) {
      ok = false
      detail = String((e && e.message) || e).slice(0, 120)
    }
    c.lastOk = ok
    c.lastRun = new Date().toISOString()
    results.push({ id: c.id, note: c.note, ok, detail })
  }
  // 重写全量（含本次未跑的其他检查）：早前只写 filter 结果会把别的检查丢掉。
  if (checks.length) { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(CHECKS, all.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8') }
  return { total: results.length, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results }
}

if (process.argv[1]?.endsWith('hypothesize.mjs')) {
  const cmd = process.argv[2] || 'checks'
  if (cmd === 'checks') console.log(JSON.stringify(runChecks(), null, 2))
  else if (cmd === 'requests') console.log(JSON.stringify(openRequests(), null, 2))
  else if (cmd === 'brief') console.log(buildBrief({}))
  else console.log('usage: hypothesize.mjs checks|requests|brief')
}
