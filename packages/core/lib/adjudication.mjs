#!/usr/bin/env node
// 修改裁定层（adj-v1，2027-01-01）：用户只负责目标；裁定规则由助手制定、编纂与维护。
// 原则（来自 2027-01-01 审计与用户授权）：
// - 可机器验证的改动（代码/数据）走客观门：快照、影子、回归检查、回滚点；测试通过才生效。
// - 主观行为规则（习惯/偏好）不得由一次普通反馈直接生效：必须是指令句，且有持久性措辞
//   （以后/每次/一律…）或至少两次独立复现；否则只存 candidate，不参与注入。
// - 自动抽取的偏好只作候选台账；只有人工维护的 STATIC_PREFERENCES 保持 active。
// - 规则候选（写死的通用规则）须回测 + 不变量都通过才批准，并写裁定台账。
// - 裁定只记录客观门与依据，不设自评总分自动放行；所有裁定 append-only 可审计。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const ADJUDICATION_VERSION = 'adj-v1'
export const ADJUDICATIONS = join(DATA_DIR, 'adjudications.jsonl')

// 持久性措辞：出现即视为用户明确要长期采用，而不是对单轮回答的即时评价。
export const DURABLE_RE = /以后|今后|从今|每次|一律|永远|始终|默认|所有|凡/
export function isDurableDirective(text) {
  return DURABLE_RE.test(String(text ?? ''))
}

export const ADJUDICATION_CHARTER = [
  { kind: 'code-patch', verdict: 'approve', gates: ['P1 forbidden-target 未命中', 'P2 有可复跑检查', 'P3 影子语法通过', 'P4 全部检查通过', 'P5 有快照回滚点'] },
  { kind: 'rule', verdict: 'approve', gates: ['R1 有 text/when', 'R2 自身回测 ok', 'R3 不变量 ok'] },
  { kind: 'habit', verdict: 'approve', gates: ['H1 原文是明确否定/禁止指令且命中具体场景', 'H2 有持久性措辞 或 已有>=1次候选复现（两次独立反馈）'] },
  { kind: 'habit', verdict: 'candidate', gates: ['H1 通过', 'H2 未通过：仅一次、无持久性措辞的普通反馈，只存候选不注入'] },
  { kind: 'habit', verdict: 'reject', gates: ['H1 失败：不是明确指令或落不到具体场景'] },
  { kind: 'preference', verdict: 'candidate', gates: ['自动抽取只入候选台账，不参与注入；静态人工维护偏好保持 active'] },
]

export function recordAdjudication({ kind = 'unknown', subject = '', verdict = 'candidate', reason = '', gates = [] } = {}) {
  const rec = {
    at: new Date().toISOString(), version: ADJUDICATION_VERSION,
    kind, subject: String(subject).slice(0, 160), verdict,
    reason: String(reason).slice(0, 300),
    gates: (Array.isArray(gates) ? gates : []).map((g) => ({ id: String(g.id ?? ''), pass: g.pass !== false, note: String(g.note ?? '').slice(0, 120) })),
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(ADJUDICATIONS, JSON.stringify(rec) + '\n', 'utf8') } catch {}
  return rec
}

export function readAdjudications() {
  try {
    if (!existsSync(ADJUDICATIONS)) return []
    return readFileSync(ADJUDICATIONS, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

/** 习惯/行为规则候选的准入裁定（纯函数，便于单测与回放）。 */
export function adjudicateHabit({ directive = false, scene = 'general', durable = false, priorCandidates = 0 } = {}) {
  const gates = [
    { id: 'H1-directive', pass: directive === true && scene !== 'general', note: '原文须是明确否定/禁止指令且命中具体场景' },
    { id: 'H2-durable-or-repeat', pass: durable === true || Number(priorCandidates) >= 1, note: '含持久性措辞（以后/每次/一律…）或已有至少一次候选复现' },
  ]
  let verdict = 'approve'
  let reason = durable ? 'explicit-durable-directive' : 'recurring-feedback'
  if (!gates[0].pass) { verdict = 'reject'; reason = 'not-directive-or-general' }
  else if (!gates[1].pass) { verdict = 'candidate'; reason = 'single-nondurable-feedback' }
  return { version: ADJUDICATION_VERSION, verdict, gates, reason }
}

if (process.argv[1]?.endsWith('adjudication.mjs')) {
  const cmd = process.argv[2] || 'list'
  if (cmd === 'charter') console.log(JSON.stringify({ version: ADJUDICATION_VERSION, charter: ADJUDICATION_CHARTER }, null, 2))
  else console.log(JSON.stringify(readAdjudications().slice(-20), null, 2))
}
