#!/usr/bin/env node
// 收尾检查器（自包含）：把「机检 + 用户纠正台账 + 词面自检」打包为一条可安装命令。
// 用法：node <core_lib>/closeout.mjs [--json] [--workspace <dir>]
// 只读用户数据；返回 { ok, proactiveExit, correctionsOpen, recallStrong, issues }。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CORRECTIONS_LEDGER, DATA_DIR } from './data-dir.mjs'
import { CORE_LIB, WORKSPACE } from './domains/hub/hub-metrics.mjs'
import { readLedger, listOpen } from './corrections.mjs'
import { severityOf } from './severity.mjs'
import { detectDataRoot, restoreFromMirror, verifyRestored } from './data-root.mjs'
import { recordIncident, closeIncident } from './incident.mjs'

const W = process.env.DSH_SELF_ITERATION_WORKSPACE || WORKSPACE

function run(file, args = [], cwd = W) {
  const p = existsSync(join(CORE_LIB, file)) ? join(CORE_LIB, file) : join(W, 'tools', file)
  const r = spawnSync(process.execPath, [p, ...args], { cwd, encoding: 'utf8' })
  const out = (r.stdout ?? '') + (r.stderr ?? '')
  return { status: r.status ?? 1, out }
}

export async function runCloseout(opts = {}) {
  const workspace = opts.workspace || W
  const issues = []
  const proactive = opts.proactive ?? run('proactive-self-check.mjs', ['--json'], workspace)
  let proactiveExit = proactive.status
  let proactiveChecks = []
  let severity = { counts: { pass: 0, blocking: 0, advisory: 0, skipped: 0 } }
  try {
    const parsed = JSON.parse(proactive.out.slice(proactive.out.indexOf('{')))
    proactiveChecks = parsed.checks ?? []
    severity = parsed.severity ?? severity
    for (const c of proactiveChecks) {
      if (c.skipped || c.ok) continue
      // 归属不同的功能：只有自迭代自己的失败算「自迭代未闭环」。
      const capacityLike = /injectedCount|warnings|indexBytes|highSimilar|lintErrors|lintWarnings/.test(String(c.detail ?? ''))
      const crossDomain = (c.name === 'failurePatterns' || c.name === 'baselineSelfCheck') && capacityLike
      const owner = crossDomain ? 'memory-hub' : (c.owner ?? 'self')
      const blocking = owner === 'self' && severityOf(c.name) === 'blocking'
      issues.push((blocking ? '机检 [blocking/self] ' : '机检 [advisory/' + owner + '] ') + c.name + '：' + c.detail)
    }
  } catch {
    issues.push('机检输出不可解析（exit ' + proactiveExit + '）')
  }
  // 数据根整体丢失：不等 30/60 分钟巡检，本轮收尾就判、本轮就修（2026-12-30 家目录被误删的教训：
  // 当时只报 config-missing，要靠用户提醒才发现根因）。
  let dataRoot = null
  try {
    const dr = detectDataRoot()
    dataRoot = { present: dr.present, partial: dr.partial, hits: dr.hits, fixable: dr.fixable, mirror: dr.mirrorPath ?? null }
    if (dr.present) {
      // 环境事故单独记账，并会在 systemPrompt 注入（不是只写进文件等人来问）。
      recordIncident({
        id: 'data-root-lost',
        title: `数据根整体丢失（记忆 ${dr.home.memoryMd} / 配置 ${dr.home.profilePatch ? '在' : '缺'} / 会话 ${dr.home.sessions}）`,
        rootCause: dr.rootCause,
        evidence: JSON.stringify(dr.symptoms),
        fix: dr.fixable ? '镜像/保险库可用则自动恢复' : '配置 home-mirror.json 的 mirror/vault，或手工跑保险库还原',
      })
      let repaired = false
      if (opts.autoRepair !== false && dr.fixable) {
        const m = restoreFromMirror()
        const v = verifyRestored()
        repaired = !!v.ok
        dataRoot.copied = m.copied
        dataRoot.skipped = m.skipped
        dataRoot.verified = v.ok
      }
      if (repaired) issues.push('机检 [advisory/self] data-root-lost：已从镜像自动恢复（copied ' + JSON.stringify(dataRoot.copied) + '）')
      else issues.push('机检 [blocking/self] data-root-lost：' + dr.rootCause)
      if (repaired) closeIncident('data-root-lost', '已自动恢复并通过 verifyRestored')
    }
  } catch (e) {
    dataRoot = { error: String((e && e.message) || e).slice(0, 120) }
  }

  const ledger = opts.ledger || CORRECTIONS_LEDGER
  const open = listOpen(readLedger(ledger))
  for (const r of open) issues.push('未闭环纠正 seq=' + r.seq + '：' + (r.snippet ?? r.cue ?? ''))

  // 机检红项自动修复：可审计撤销通道（隔离/失效/回滚），只撤不改判据、不放宽锚集。
  const repairs = []
  if (opts.autoRepair !== false && issues.length) {
    const { autoRepair } = await import('./auto-repair.mjs')
    const rep = autoRepair({ workspace, issues, ledger })
    repairs.push(...rep.repairs)
    if (rep.repairs.length) {
      const { revoke } = await import('./revocation.mjs')
      for (const r of rep.repairs) {
        const done = revoke(r.kind, r.id, r.reason)
        if (done.ok) issues.push('已撤销 ' + r.kind + ' ' + r.id + '（' + r.reason + '）')
      }
    }
  }

  // 词面自检（有脚本时纳入，缺失不误判为失败）
  let recallStrong = 0
  const recallScript = join(workspace, 'tools', 'session-recall-check.js')
  if (existsSync(recallScript)) {
    const r = opts.recall ?? run('session-recall-check.js', [], workspace)
    const m = /【强断言】库中查不到对应记录的 (\d+) 个/.exec(r.out)
    recallStrong = m ? +m[1] : 0
    if (recallStrong > 0) issues.push('词面自检强断言 ' + recallStrong + ' 个')
  }

  return {
    ok: severity.counts.blocking === 0 && open.length === 0 && recallStrong === 0 && proactiveExit === 0,
    checkedAt: new Date().toISOString(),
    workspace,
    proactiveExit,
    proactiveChecks: proactiveChecks.length,
    severity: severity.counts,
    correctionsOpen: open.length,
    recallStrong,
    repairs,
    dataRoot,
    issues,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const i = args.indexOf('--workspace')
  const r = await runCloseout(i >= 0 ? { workspace: args[i + 1] } : {})
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2))
  else {
    console.log('收尾检查：' + (r.ok ? '全部通过 ✓' : '发现 ' + r.issues.length + ' 项 ✗'))
    console.log('  机检 exit=' + r.proactiveExit + '（' + r.proactiveChecks + ' 项；blocking ' + r.severity.blocking + ' / advisory ' + r.severity.advisory + ' / n/a ' + r.severity.skipped + '）；未闭环纠正 ' + r.correctionsOpen + ' 条；词面强断言 ' + r.recallStrong + ' 个；自动撤销 ' + r.repairs.length + ' 次')
    for (const s of r.issues) console.log('  ✗ ' + s)
  }
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('closeout.mjs')) main()
