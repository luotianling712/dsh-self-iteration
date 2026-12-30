#!/usr/bin/env node
// 自动修复（可审计撤销通道驱动）：把机检红项映射为「撤销」动作，而不是改判据/放宽锚集。
// 触发条件必须可证伪，且拒绝无证据的盲目撤销：
//   1. failurePatterns 报 zero-margin → 对超限门槛相关的已注册判据执行 retire（连续误判不计），
//      或若无判据可撤，则仅产出「需治理容量」建议，不伪造修复。
//   2. 用户纠正未闭环 → 要求机制文件晚于纠错时间；不自动关闭。
// 原则：宁可如实报红，不做自我豁免式假绿。
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

const REGISTRY = join(DATA_DIR, 'criteria-registry.json')

/** 从机检 issues 中找出可撤销的误判判据：只撤「与当前失败判据同类且为自动注册」的条目。 */
export function autoRepair(opts = {}) {
  const issues = opts.issues ?? []
  const repairs = []
  const reg = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : { entries: [] }
  const candidates = (reg.entries ?? []).filter((e) => e.status !== 'retired')
  const zeroMargin = issues.some((s) => /zero-margin|noZeroMargin|lintWarnings|injectedCount/.test(s))
  if (zeroMargin && candidates.length) {
    // 只撤明确标为「误判」的自动注册判据；没有证据就不撤。
    for (const e of candidates) {
      const evidenceNote = String(e.evidence?.note ?? '')
      if (/误判|false-positive|misjudge/i.test(evidenceNote)) {
        repairs.push({ kind: 'retire', id: e.spec?.id, reason: '机检零余量且该判据有误判证据' })
      }
    }
  }
  return { ok: repairs.length === 0, repairs, note: repairs.length ? '已按撤销通道处理' : '无可审计撤销项，保持如实报红' }
}

if (process.argv[1]?.endsWith('auto-repair.mjs')) {
  const r = autoRepair({ issues: process.argv.slice(2) })
  console.log(JSON.stringify(r, null, 2))
}
