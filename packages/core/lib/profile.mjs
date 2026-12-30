#!/usr/bin/env node
// 画像层：从有效信号聚合出用户习惯画像（机器可读，不注入原文）。
// 口径（schemaVersion 2）：任务多标签（不确定归 unknown）、指令类型分布、最终回复字数、
// 纠正热点只统计未闭环/近30天（已闭环降权、误判剔除）并区分对象/范围与歧义。
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readSignals, isValidSignal } from './signals.mjs'

const PROFILE = join(DATA_DIR, 'profile.json')
export const PROFILE_SCHEMA_VERSION = 2

export function readCorrections(limit = 200) {
  const p = join(DATA_DIR, 'corrections.jsonl')
  if (!existsSync(p)) return []
  const lines = readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  const out = []
  for (const l of lines.slice(-limit)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}

/** 误判条目（授权指令被 cue 误登记）：不计入画像与偏好。 */
export function isMisjudgedCorrection(c) {
  return /误入台账|非纠正|误判/.test(String(c?.note ?? ''))
}

export const HOTSPOT_TOPICS = {
  objectScope: /我说的是|不是这个|搞错|对象|范围|哪个/,
  pace: /一次性做完|只要成果|只要结果|停等|分阶段|中途/,
  ambiguity: /歧义|没理解|理解错|先问|真想不通|过度思考|猜/,
  overreach: /过度|扩展|擅自|自己发挥|想太多/,
  incompleteness: /没做|漏|不全|半截|还没|只做了/,
  noVerify: /没验|没测|没跑|声称|假绿/,
  style: /太长|太啰嗦|啰嗦|废话|排版|空格|AI味|反AI/,
}

/** 纠正热点：误判剔除；未闭环权重 1；已闭环 30 天内权重 0.3，超过 30 天不计。 */
export function correctionHotspots(corrections = [], now = Date.now()) {
  const counts = {}
  for (const c of corrections) {
    if (isMisjudgedCorrection(c)) continue
    let w = 1
    if (c.status === 'closed') {
      const closedAt = Number(c.closedAt ?? c.at ?? 0)
      w = (now - closedAt) > 30 * 86400000 ? 0 : 0.3
    }
    if (!w) continue
    const text = String(c.snippet ?? c.cue ?? '')
    for (const [k, re] of Object.entries(HOTSPOT_TOPICS)) {
      if (re.test(text)) counts[k] = +((counts[k] ?? 0) + w).toFixed(2)
    }
  }
  return counts
}

export function buildProfile(opts = {}) {
  const now = opts.now ?? Date.now()
  // 空轮/无会话 id 的脏记录不能进入画像：否则 turns 虚增，avgUserChars=0 还会误判「简洁有效」。
  const signals = (opts.signals ?? readSignals(opts.window ?? 300)).filter(isValidSignal)
  const corrections = opts.corrections ?? readCorrections()
  const validCorrections = corrections.filter((c) => !isMisjudgedCorrection(c))
  const n = signals.length
  if (!n) {
    const empty = { schemaVersion: PROFILE_SCHEMA_VERSION, builtAt: new Date().toISOString(), turns: 0, note: '信号不足：先积累轮次再建画像' }
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(PROFILE, JSON.stringify(empty, null, 2), 'utf8') } catch {}
    return empty
  }
  const taskMix = {}
  const instructionMix = {}
  let userChars = 0, asstChars = 0, followUps = 0, failures = 0, toolCount = 0
  const toolMix = {}
  for (const s of signals) {
    const task = s.task ?? 'unknown'
    taskMix[task] = (taskMix[task] ?? 0) + 1
    const ik = s.instructionKind ?? 'unknown'
    instructionMix[ik] = (instructionMix[ik] ?? 0) + 1
    userChars += s.userChars ?? 0
    asstChars += s.assistantChars ?? 0
    if (s.followUp) followUps += 1
    failures += s.toolFailures ?? 0
    for (const t of s.tools ?? []) { toolCount += 1; toolMix[t] = (toolMix[t] ?? 0) + 1 }
  }
  const topTask = Object.entries(taskMix).filter(([k]) => k !== 'unknown').sort((a, b) => b[1] - a[1])[0]
  const followUpRate = +(followUps / n).toFixed(2)
  const profile = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    builtAt: new Date().toISOString(),
    turns: n,
    taskMix,
    dominantTask: topTask ? topTask[0] : 'unknown',
    instructionMix,
    avgUserChars: Math.round(userChars / n),
    avgAssistantChars: Math.round(asstChars / n),
    // 追问率 = 隐性「上轮没答到位」比例；历史口径命中率仅 3.8%，校准前不参与策略（followUpCalibrated=false）。
    followUpRate,
    followUpCalibrated: false,
    toolFailureRate: +(failures / Math.max(toolCount, 1)).toFixed(2),
    toolMix: Object.fromEntries(Object.entries(toolMix).sort((a, b) => b[1] - a[1]).slice(0, 12)),
    corrections: validCorrections.length,
    correctionHotspots: correctionHotspots(corrections, now),
    // 详略倾向：最终回复/用户字数比 >6 且追问率高 → 可能偏啰嗦；用户短问且追问率低 → 简洁有效
    verbosityHint: (() => {
      const ratio = asstChars / Math.max(userChars, 1)
      if (ratio > 6 && followUpRate > 0.2) return 'too-verbose'
      if (ratio < 2.5 && followUpRate < 0.2) return 'concise-works'
      return 'balanced'
    })(),
  }
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(PROFILE, JSON.stringify(profile, null, 2), 'utf8') } catch {}
  return profile
}

export function readProfile() {
  try { return JSON.parse(readFileSync(PROFILE, 'utf8')) } catch { return null }
}

if (process.argv[1]?.endsWith('profile.mjs')) {
  console.log(JSON.stringify(buildProfile(), null, 2))
}
