#!/usr/bin/env node
// F 阶段（v4.1）：习惯提取——用户明确的否定/禁止指令 → 条件偏好 {场景, 反例, 验证用例}。
// 2027-01-01 收紧：追问、抱怨、讨论句（含「吗/是否/怎么/为什么」等）不再自动升级为长期习惯；
// 隐式信号只有本身就是明确指令句时才收录。理由：一次追问不等于一条偏好，自动把提问写成
// 「避免……」会在后续工程轮次注入垃圾约束，正是「从一次反馈提炼长期规则」的误用。
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readCorrections } from './profile.mjs'
import { adjudicateHabit, isDurableDirective, recordAdjudication } from './adjudication.mjs'

export const HABITS = join(DATA_DIR, 'habits.jsonl')
// 不单用裸「别」：它会命中「特别/区别/分别/类别」等词，把普通陈述误判成否定指令。
const NEG = /不要|不要再|别再|别把|别用|别给|别让|别太|别总|别乱|别随便|禁止|避免|不能|不需要|一律|以后每次|不希望/
const ASK = /[?？]|是否|为什么|怎么|怎样|如何|什么|哪个|哪些|有没有|能不能|可不可以|是不是|会不会|要不要|行不行|对不对|值不值得/
const ASK_TAIL = /(吗|呢|么|嘛)[。！!…~～\s]*$/
const SCENES = [
  ['pace', /一次性|停等|确认|分阶段|中途/],
  ['style', /排版|空格|太长|啰嗦|AI味|废话|字体/],
  ['verify', /验证|实测|跑|测|假绿|声称/],
  ['object', /对象|范围|哪个|搞错|我说的是/],
  ['overreach', /过度|擅自|扩展|发挥|想太多/],
  ['cost', /成本|token|费用|预算/],
]

const rows = (f) => { try { return readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
const append = (f, obj) => { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(f, JSON.stringify(obj) + '\n', 'utf8') }
const hash = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return 'habit-' + (h >>> 0).toString(16) }

function sceneOf(text) { return (SCENES.find(([, re]) => re.test(String(text))) ?? ['general'])[0] }

/** 是否是一条可执行的明确偏好指令（有否定/禁止词、不是问句）。 */
export function isDirectiveFeedback(text) {
  const s = String(text ?? '').trim()
  if (s.length < 4 || !NEG.test(s)) return false
  if (ASK.test(s) || ASK_TAIL.test(s)) return false
  return true
}

/** 从明确的否定指令与纠正文本里提取条件偏好；同一文案去重，不重复写。 */
export function extractHabits({ texts = [], corrections = [], implicitTexts = [] } = {}) {
  const found = []
  const push = (text, source) => {
    const s = String(text).trim()
    if (!s || s.length < 4) return
    if (!isDirectiveFeedback(s)) return
    const scene = sceneOf(s)
    // 落不到具体场景的文本永远不注入，不必占习惯台账。
    if (scene === 'general' || s.length > 200) return
    const avoid = s.slice(0, 80)
    found.push({ id: hash(scene + avoid), scene, avoid, source })
  }
  for (const t of texts) push(t, 'neg-sample')
  for (const c of corrections) push(c.snippet ?? c.cue ?? '', 'correction')
  for (const t of implicitTexts) push(t, 'implicit')
  // 已生效/已拒绝/已退役的不再重复提取；candidate 允许再次出现，由 registerHabits 判定是否够格升级。
  const existing = new Set(readHabits().filter((h) => h.status !== 'candidate').map((h) => h.id))
  const seen = new Set()
  return found.filter((h) => {
    if (existing.has(h.id) || seen.has(h.id)) return false
    seen.add(h.id)
    return true
  })
}

/** 验证用例：直接拿习惯本身做输入，而不是套一份与习惯无关的通用模板。 */
export function habitCase(habit) {
  return { input: String(habit.avoid ?? ''), expectScene: habit.scene ?? 'general', habitId: habit.id }
}

export function registerHabits(list = []) {
  const out = []
  const prior = readHabits()
  for (const h of list) {
    const priorCandidates = prior.filter((x) => x.id === h.id && x.status === 'candidate').length
    const scene = h.scene ?? sceneOf(h.avoid)
    const adj = adjudicateHabit({
      directive: isDirectiveFeedback(h.avoid),
      scene,
      durable: isDurableDirective(h.avoid),
      priorCandidates,
    })
    const status = adj.verdict === 'approve' ? 'active' : adj.verdict === 'candidate' ? 'candidate' : 'rejected'
    const rec = { ...h, scene, at: new Date().toISOString(), status, case: habitCase(h), adjudication: { version: adj.version, verdict: adj.verdict, reason: adj.reason } }
    if (status === 'active') rec.expiresAt = new Date(Date.now() + 30 * 86400000).toISOString()
    append(HABITS, rec)
    recordAdjudication({ kind: 'habit', subject: h.id, verdict: adj.verdict, reason: adj.reason, gates: adj.gates })
    out.push(rec)
  }
  return out
}
export function readHabits() { return rows(HABITS) }
// active 且有 expiresAt 的，过期自动退出注入（30 天未复现需重新学习，不永久沉积）。
export function activeHabits() {
  const now = Date.now()
  return readHabits().filter((h) => h.status === 'active' && !(h.expiresAt && Date.parse(h.expiresAt) <= now))
}

/** 验证用例执行：检查每条 active 习惯的原文本身是指令、且命中登记时的场景。 */
export function verifyHabits() {
  const rows = activeHabits().map((h) => {
    const input = String(h.avoid ?? '')
    const expect = h.scene ?? 'general'
    const ok = expect !== 'general' && isDirectiveFeedback(input) && sceneOf(input) === expect
    return { id: h.id, input, expect, scene: sceneOf(input), ok }
  })
  return { total: rows.length, failed: rows.filter((r) => !r.ok).length, rows }
}

/** 扫描最近的纠正 + 给定文本，提取并登记新习惯（宿主轮末与 CLI 共用）。 */
export function syncHabits({ texts = [], corrections = null, implicitTexts = [] } = {}) {
  const fresh = extractHabits({ texts, corrections: corrections ?? readCorrections(), implicitTexts })
  return registerHabits(fresh)
}

if (process.argv[1]?.endsWith('habits.mjs')) {
  const cmd = process.argv[2] || 'list'
  if (cmd === 'sync') console.log(JSON.stringify(syncHabits(), null, 2))
  else console.log(JSON.stringify({ total: readHabits().length, active: activeHabits().length, list: activeHabits() }, null, 2))
}
