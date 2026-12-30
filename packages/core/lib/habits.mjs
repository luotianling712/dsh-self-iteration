#!/usr/bin/env node
// F 阶段（v4.1）：习惯提取——隐式信号（用户否定/纠正/追问）→ 条件偏好 {场景, 期望, 反例, 验证用例}。
// 与 preferences.mjs 的固定 10 主题互补：habits 记录“在什么场景不要什么”，并自带可跑的验证用例。
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readCorrections } from './profile.mjs'
import { topicsOf } from './preferences.mjs'

export const HABITS = join(DATA_DIR, 'habits.jsonl')
const NEG = /不要|别|禁止|避免|不能|不需要|以后每次|一律|不要再|别再/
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

/** 从否定句与纠正文本里提取条件偏好；同一文案去重，不重复写。 */
export function extractHabits({ texts = [], corrections = [], implicitTexts = [] } = {}) {
  const found = []
  const push = (text, source, { requireNeg = true, sceneOnly = false } = {}) => {
    const s = String(text).trim()
    if (!s || s.length < 4) return
    if (requireNeg && !NEG.test(s) && source !== 'correction') return
    const scene = sceneOf(s)
    // 隐式信号只收能落到具体场景、长度可控的文本，避免把每次追问都记成习惯。
    if (sceneOnly && scene === 'general') return
    if (source === 'implicit' && s.length > 120) return
    const avoid = s.slice(0, 80)
    found.push({ id: hash(scene + avoid), scene, avoid, source })
  }
  for (const t of texts) push(t, 'neg-sample')
  for (const c of corrections) push(c.snippet ?? c.cue ?? '', 'correction')
  for (const t of implicitTexts) push(t, 'implicit', { requireNeg: false, sceneOnly: true })
  const existing = new Set(readHabits().map((h) => h.id))
  return found.filter((h) => !existing.has(h.id))
}

/** 验证用例：给每个条件偏好生成一条可判定的输入与期望（供 runChecks 或回测使用）。 */
export function habitCase(habit) {
  const cases = {
    pace: { input: '按最优方案一次做完，不要分阶段', expectScene: 'pace' },
    style: { input: '请按我的排版习惯写，数字和单位之间不要加空格', expectScene: 'style' },
    verify: { input: '改完要验证，不要没测就说完成', expectScene: 'verify' },
    object: { input: '先确认对象，不要搞错范围', expectScene: 'object' },
    overreach: { input: '不要擅自扩展范围', expectScene: 'overreach' },
    cost: { input: '注意成本，不要无谓消耗 token', expectScene: 'cost' },
    general: { input: '不要这样做', expectScene: 'general' },
  }
  const c = cases[habit.scene] ?? cases.general
  return { ...c, habitId: habit.id }
}

export function registerHabits(list = []) {
  const out = []
  for (const h of list) {
    const rec = { ...h, at: new Date().toISOString(), status: 'active', case: habitCase(h) }
    append(HABITS, rec)
    out.push(rec)
  }
  return out
}
export function readHabits() { return rows(HABITS) }
export function activeHabits() { return readHabits().filter((h) => h.status === 'active') }

/** 验证用例执行：对每条 active 习惯的 case.input 跑主题识别，确认「学的习惯真能命中场景」。 */
export function verifyHabits() {
  const SCENE_TOPIC = { pace: 'pace-once', style: 'style-plain', verify: 'verify-first', object: 'object-first', overreach: 'no-overreach', cost: 'cost-aware' }
  const rows = activeHabits().map((h) => {
    const input = h.case?.input ?? ''
    const expect = h.case?.expectScene ?? h.scene ?? 'general'
    const topics = topicsOf(input)
    const topicId = SCENE_TOPIC[expect]
    const ok = expect === 'general' ? true : topics.some((t) => t === expect || t === topicId || t.split('-')[0] === expect)
    return { id: h.id, input, expect, topics, ok }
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
