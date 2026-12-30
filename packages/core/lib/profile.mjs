#!/usr/bin/env node
// 画像层：从信号聚合出用户习惯画像（机器可读，不是我手写的记忆条目）。
// 解决「怎么从交互里学出习惯」：任务分布、详略线索、追问率、纠正热点、节奏。
// 输出 profile.json 供策略层读取；不注入原文，只供内部决策与报告。
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readSignals, isValidSignal } from './signals.mjs'

const PROFILE = join(DATA_DIR, 'profile.json')

function readCorrections(limit = 200) {
  const p = join(DATA_DIR, 'corrections.jsonl')
  if (!existsSync(p)) return []
  const lines = readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  const out = []
  for (const l of lines.slice(-limit)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}

/** 纠正热点：把纠正片段按主题归类，统计哪类反复出现。 */
export function correctionHotspots(corrections = []) {
  const topics = {
    ambiguity: /歧义|没理解|理解错|我说的是|问你|先问|猜/i,
    overreach: /过度|扩展|擅自|自己发挥|想太多/i,
    incompleteness: /没做|漏|不全|半截|还没|只做了/i,
    wrongTarget: /不是这个|搞错|对象|哪个/i,
    noVerify: /没验|没测|没跑|声称|假绿/i,
    style: /太长|太啰嗦|啰嗦|啰嗦|废话|排版|空格/i,
  }
  const counts = {}
  for (const c of corrections) {
    const text = String(c.snippet ?? c.cue ?? '')
    for (const [k, re] of Object.entries(topics)) if (re.test(text)) counts[k] = (counts[k] ?? 0) + 1
  }
  return counts
}

export function buildProfile(opts = {}) {
  // 空轮/无会话 id 的脏记录不能进入画像：否则 turns 虚增，avgUserChars=0 还会误判「简洁有效」。
  const signals = (opts.signals ?? readSignals(opts.window ?? 300)).filter(isValidSignal)
  const corrections = opts.corrections ?? readCorrections()
  const n = signals.length
  if (!n) {
    const empty = { builtAt: new Date().toISOString(), turns: 0, note: '信号不足：先积累轮次再建画像' }
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(PROFILE, JSON.stringify(empty, null, 2), 'utf8') } catch {}
    return empty
  }
  const taskMix = {}
  let userChars = 0, asstChars = 0, followUps = 0, failures = 0, toolCount = 0
  const toolMix = {}
  for (const s of signals) {
    taskMix[s.task] = (taskMix[s.task] ?? 0) + 1
    userChars += s.userChars ?? 0
    asstChars += s.assistantChars ?? 0
    if (s.followUp) followUps += 1
    failures += s.toolFailures ?? 0
    for (const t of s.tools ?? []) { toolCount += 1; toolMix[t] = (toolMix[t] ?? 0) + 1 }
  }
  const topTask = Object.entries(taskMix).sort((a, b) => b[1] - a[1])[0]
  const profile = {
    builtAt: new Date().toISOString(),
    turns: n,
    taskMix,
    dominantTask: topTask ? topTask[0] : 'qa',
    avgUserChars: Math.round(userChars / n),
    avgAssistantChars: Math.round(asstChars / n),
    // 追问率 = 隐性「上轮没答到位」比例；越高说明该更详尽/更该先澄清
    followUpRate: +(followUps / n).toFixed(2),
    toolFailureRate: +(failures / Math.max(toolCount, 1)).toFixed(2),
    toolMix: Object.fromEntries(Object.entries(toolMix).sort((a, b) => b[1] - a[1]).slice(0, 12)),
    corrections: corrections.length,
    correctionHotspots: correctionHotspots(corrections),
    // 详略倾向：用户短问、我长篇 → 可能偏啰嗦；用户短问且追问率低 → 简洁有效
    verbosityHint: (() => {
      const ratio = asstChars / Math.max(userChars, 1)
      if (ratio > 6 && followUps / n > 0.2) return 'too-verbose'
      if (ratio < 2.5 && followUps / n < 0.2) return 'concise-works'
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
