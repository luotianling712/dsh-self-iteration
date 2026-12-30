#!/usr/bin/env node
// 策略层：条件化规则库（R1–R7），宁可不注入也不误注入。
// R1 明确指令不澄清（只是决策，不产生文本）；R2 仅指代不明才先问；R3 工程必实测；
// R4 近30天风格热点≥2 才注排版；R5 too-verbose 才压缩；R6 校准追问率高才补依据；R7 轻问答直答。
// 每轮最多 2 条、总长 ≤120 字；无有效画像不注入；停用的规则（rule-status.json）不注入。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { classifyTaskDetail } from './signals.mjs'
import { classifyInstruction } from './instruction.mjs'
import { readProfile } from './profile.mjs'
import { loadRuleStatus } from './effects.mjs'

export const RULES = {
  R1: { text: '', desc: '明确指令不澄清，直接执行' },
  R2: { text: '先确认对象再动手', desc: '指代不明且无具体对象时才先问' },
  R3: { text: '改完必须实测，不凭推断声明完成', desc: '工程任务' },
  R4: { text: '注意排版与用词习惯', desc: '近30天风格纠正≥2' },
  R5: { text: '回答压缩到结论+必要证据，不铺陈', desc: '画像判 too-verbose' },
  R6: { text: '关键结论的依据一并给出，减少来回', desc: '校准后追问率偏高' },
  R7: { text: '轻问答：直接给答案，不展开流程', desc: '轻问答' },
}
const ENGINEERING_RE = /实现|落地|修改|改代码|修复|写代码|提交|发布|验收|部署|重构|排查|接入|升级|迁移|重做|替换|清理/
const ENGINEERING_TASKS = ['dsh-plugin', 'ops', 'dlsite-translation']

// 已批准的候选规则（来自 rule-candidates.jsonl，经隐藏套件/回测通过后标 approved）；按本轮上下文条件触发。
function approvedRules(context = {}) {
  try {
    const f = join(DATA_DIR, 'rule-candidates.jsonl')
    if (!existsSync(f)) return []
    const rows = []
    for (const l of readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { rows.push(JSON.parse(l)) } catch {} }
    return rows.filter((r) => r.status === 'approved' && r.text && (
      (r.when === 'repeat' && context.repeat) || (r.when === 'tool-fail' && context.toolFail) || (r.when === 'open-corr' && context.openCorr)
    )).map((r) => r.text)
  } catch { return [] }
}

/** 纯函数：画像 + 本轮输入 → 策略（规则 id 与文本）。 */
export function deriveStrategy(profile, userText = '', opts = {}) {
  const text = String(userText ?? '').trim()
  const tools = opts.tools ?? []
  const ins = opts.instruction ?? classifyInstruction(text, opts)
  const detail = opts.taskDetail ?? classifyTaskDetail(text, tools)
  const p = profile ?? {}
  const base = {
    at: new Date().toISOString(),
    task: detail.primary,
    taskConfidence: detail.confidence,
    instruction: ins.kind,
    ambiguous: !!ins.ambiguous,
    tier: 'light',
    verbosity: p.verbosityHint ?? 'balanced',
    followUpRate: p.followUpRate ?? 0,
    topHotspot: null,
    rules: [],
    ruleIds: [],
    reasons: {},
  }
  if (!text && !tools.length) return base
  if (!(Number(p.turns) > 0)) return { ...base, note: 'no-profile' }
  const hotspots = p.correctionHotspots ?? {}
  const top = Object.entries(hotspots).sort((a, b) => b[1] - a[1])[0]
  if (top) base.topHotspot = { key: top[0], count: top[1] }
  const engineering = (ins.kind === 'instruction' || ins.kind === 'authorization')
    ? (ENGINEERING_RE.test(text) || ENGINEERING_TASKS.includes(detail.primary))
    : false
  base.tier = engineering ? 'engineering' : 'light'
  const candidates = []
  if (ins.ambiguous && ins.kind === 'instruction') candidates.push(['R2', '指代不明且无具体对象'])
  if (engineering) candidates.push(['R3', '工程任务'])
  if (Number(hotspots.style ?? 0) >= 2) candidates.push(['R4', '近30天风格纠正≥2'])
  if (p.verbosityHint === 'too-verbose') candidates.push(['R5', '画像判 too-verbose'])
  if (p.followUpCalibrated && Number(p.followUpRate) >= 0.15 && engineering) candidates.push(['R6', '校准后追问率偏高'])
  // 诊断类短问句不算轻问答：实验 exp-5f3224100c 显示 R7 在「为什么报错500」这类上误触发。
  const diagnosticShort = /报错|错误|异常|失败|崩溃|超时|原因/.test(text)
  if (base.tier === 'light' && !diagnosticShort && (ins.greeting || (ins.question && text.length <= 10))) candidates.push(['R7', '轻问答'])
  const disabled = opts.ruleStatus ?? loadRuleStatus()
  const chosen = candidates.filter(([id]) => disabled?.[id]?.status !== 'disabled').slice(0, 2)
  base.ruleIds = chosen.map(([id]) => id)
  base.rules = chosen.map(([id]) => RULES[id].text).filter(Boolean)
  base.reasons = Object.fromEntries(chosen.map(([id, why]) => [id, why]))
  // 学习回接：已批准的候选规则在上下文条件满足时追加（总数仍 ≤2 条）。
  for (const extra of approvedRules(opts.context ?? {})) {
    if (base.rules.length >= 2) break
    if (!base.rules.includes(extra)) base.rules.push(extra)
  }
  return base
}

/** 注入文本：只在有可行动规则时才注入，空数组返回空串（不污染上下文）。 */
function habitMatches(scene, s) {
  if (scene === 'pace' || scene === 'object') return s.instruction === 'instruction' || s.instruction === 'authorization'
  if (scene === 'verify' || scene === 'cost' || scene === 'overreach') return s.tier === 'engineering'
  if (scene === 'style') return s.verbosity === 'too-verbose' || !!s.topHotspot
  return true
}

/** 注入文本：可行动规则（最多 2 条）+ 命中的条件习惯（最多 2 条，来自 habits.jsonl）。 */
export function strategyText(strategy, opts = {}) {
  if (!strategy || !strategy.rules?.length) return ''
  const base = `【自适应】${strategy.rules.slice(0, 2).join('；')}。`
  // 场景未识别的习惯（general）不参与注入：避免把「不要这样做」这类无场景偏好塞进任意轮次。
  const habits = (opts.habits ?? []).filter((h) => h && h.status === 'active' && h.scene !== 'general')
  const matched = habits.filter((h) => habitMatches(h.scene, strategy)).slice(0, 2)
  if (!matched.length) return base
  return base + `【习惯】${matched.map((h) => h.want || `避免${String(h.avoid ?? '').slice(0, 40)}`).join('；')}。`
}

export function currentStrategy(userText = '', opts = {}) {
  return deriveStrategy(readProfile(), userText, opts)
}

if (process.argv[1]?.endsWith('strategy.mjs')) {
  const text = process.argv.slice(2).join(' ')
  const s = currentStrategy(text)
  console.log(JSON.stringify(s, null, 2))
  console.log(strategyText(s))
}
