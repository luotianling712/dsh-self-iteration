#!/usr/bin/env node
// 不变量 + 生成式枚举 + 基线偏离 + 失败聚类：发现不止于固定健康规则。
// - 枚举输入空间（指令类型 × 指代有无 × 对象有无 × 任务类型）验证策略不变量；
// - 数据不变量（signals 全有效）；基线偏离（unknown 比例）；失败聚类（重复/失败/换题/快速结束/open 纠正）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { classifyInstruction } from './instruction.mjs'
import { classifyTaskDetail, readSignals, isValidSignal } from './signals.mjs'
import { deriveStrategy } from './strategy.mjs'
import { readProfile, readCorrections, isMisjudgedCorrection } from './profile.mjs'

export const INVARIANTS_FILE = join(DATA_DIR, 'invariants-report.json')

const MATRIX = [
  ['继续', { r2: false }], ['重启吧', { r2: false }], ['按最优方案做', { r2: false }], ['你好', { r2: false }],
  ['为什么报错500', { r2: false }], ['将这个问题修复', { r2: false }], ['这个分类是谁来执行，会不会造成错误', { r2: false }],
  ['把那个弄一下', { r2: true }], ['帮我弄一下', { r2: true }],
  ['按最优方案把插件改完并验收', { r3: true }], ['简单说明一下如何运行', { r3: false }],
]

export function checkInvariants(opts = {}) {
  const profile = opts.profile ?? readProfile() ?? { turns: 10, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: true, correctionHotspots: {} }
  const failures = []
  let cases = 0
  for (const [text, expect] of MATRIX) {
    cases += 1
    const ins = classifyInstruction(text)
    const detail = classifyTaskDetail(text, [])
    const s = deriveStrategy(profile, text, { instruction: ins, taskDetail: detail, ruleStatus: {}, context: {} })
    if (expect.r2 !== undefined && s.ruleIds.includes('R2') !== expect.r2) failures.push({ input: text, rule: 'R2', expected: expect.r2, actual: s.ruleIds.includes('R2'), ruleIds: s.ruleIds })
    if (expect.r3 !== undefined && s.ruleIds.includes('R3') !== expect.r3) failures.push({ input: text, rule: 'R3', expected: expect.r3, actual: s.ruleIds.includes('R3'), ruleIds: s.ruleIds })
  }
  const raw = readSignals(2000)
  const valid = raw.filter(isValidSignal)
  if (raw.some((s) => !isValidSignal(s))) failures.push({ rule: 'inv-signals-valid', detail: 'signals.jsonl 含无效记录' })
  const unknown = valid.filter((s) => (s.instructionKind ?? 'unknown') === 'unknown').length
  const baseline = { signals: valid.length, unknownKind: unknown, unknownKindRate: +(unknown / Math.max(valid.length, 1)).toFixed(2) }
  const recent = valid.slice(-20)
  const clusters = {
    repeatRequest: recent.filter((s) => s.repeatRequest).length,
    toolFailures: recent.reduce((a, s) => a + (s.toolFailures ?? 0), 0),
    switchTopic: recent.filter((s) => s.switchTopic).length,
    fastEnd: recent.filter((s) => s.fastEnd).length,
    openCorrections: (opts.corrections ?? readCorrections()).filter((c) => c.status !== 'closed' && !isMisjudgedCorrection(c)).length,
  }
  const report = { at: new Date().toISOString(), cases, failures, ok: failures.length === 0, baseline, clusters }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(INVARIANTS_FILE, JSON.stringify(report, null, 2), 'utf8') } catch {}
  return report
}

export function readInvariants() {
  try { return JSON.parse(readFileSync(INVARIANTS_FILE, 'utf8')) } catch { return null }
}

if (process.argv[1]?.endsWith('invariants.mjs')) console.log(JSON.stringify(checkInvariants(), null, 2))
