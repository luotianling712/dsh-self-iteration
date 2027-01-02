#!/usr/bin/env node
// 偏好记忆层：把用户明确说过的习惯、纠正台账、已确认记忆抽成条目（preferences.jsonl）。
// 带来源、状态、置信度；同 topic 合并；误判/被推翻的 retired；与记忆/AGENTS 重复的只留指针，不重复注入。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { readCorrections, isMisjudgedCorrection } from './profile.mjs'

const PREFS = join(DATA_DIR, 'preferences.jsonl')

// [topic, 正则, 可行动文本]
export const PREFERENCE_TOPICS = [
  ['pace-once', /一次性做完|只要成果|只要结果|停等|分阶段|中途确认/, '一次性做完，不中途停等确认'],
  ['clarify-ambiguous', /歧义|没理解|理解错|真想不通|先问|过度思考/, '遇到没理解或歧义时先问，不过度猜测'],
  ['object-first', /我说的是|不是这个|搞错|对象|范围|哪个/, '先确认对象和范围再动手'],
  ['verify-first', /没验|没测|没跑|声称|假绿|验证/, '改完必须实测，不凭推断声明完成'],
  ['no-overreach', /过度|扩展|擅自|自己发挥|想太多/, '不做超出用户所指的扩展'],
  ['style-plain', /太长|太啰嗦|啰嗦|废话|排版|空格|AI味|反AI/, '简体中文、结论先行、反AI味、数字与单位不加空格'],
  ['no-overwrite', /覆盖|原文件|备份/, '不改用户原文件，改动另存'],
  ['read-source', /源码|查证|先查|数据/, '先查源码或数据再下结论'],
  ['auth-boundary', /授权|权限|不可逆|确认/, '不可逆或需权限的操作先确认'],
  ['cost-aware', /成本|token|费用|预算/, '成本敏感，不无谓消耗'],
]
export const STATIC_PREFERENCES = [
  ['pace-once', 'memory:do-not-stage-when-user-wants-one-shot', '一次性做完，不中途停等确认'],
  ['clarify-ambiguous', 'memory:ask-on-ambiguity-no-guessing', '遇到没理解或歧义时先问，不过度猜测'],
  ['verify-first', 'memory:verify-completion-against-original-plan', '改完必须实测，不凭推断声明完成'],
  ['style-plain', 'memory:anti-ai-writing-style', '简体中文、结论先行、反AI味、数字与单位不加空格'],
  ['no-overwrite', 'memory:no-overwrite-user-files', '不改用户原文件，改动另存'],
  ['read-source', 'memory:reuse-known-paths-before-improvising', '先查源码或数据再下结论'],
  ['auth-boundary', 'memory:dsh-handoff-authorization-boundary', '不可逆或需权限的操作先确认'],
  ['cost-aware', 'memory:cost-optimization-preserve-coverage', '成本敏感，不无谓消耗'],
]

export function topicsOf(text = '') {
  const t = String(text)
  return PREFERENCE_TOPICS.filter(([, re]) => re.test(t)).map(([topic]) => topic)
}
export function topicText(topic) {
  return PREFERENCE_TOPICS.find(([t]) => t === topic)?.[2] ?? topic
}
export function readPreferences() {
  if (!existsSync(PREFS)) return []
  const out = []
  for (const l of readFileSync(PREFS, 'utf8').trim().split(/\r?\n/).filter(Boolean)) { try { out.push(JSON.parse(l)) } catch {} }
  return out
}
export function writePreferences(rows) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(PREFS, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8') } catch {}
}
function upsert(rows, { topic, text, source, confidence = 0.7, status = 'active', at = new Date().toISOString() }) {
  const i = rows.findIndex((r) => r.topic === topic)
  if (i >= 0) {
    const r = rows[i]
    r.lastConfirmedAt = at
    r.confidence = Math.min(1, +((Number(r.confidence) || 0.5) + 0.1).toFixed(2))
    if (source && !(r.sources ?? []).includes(source)) r.sources = [...(r.sources ?? []), source].slice(-8)
    if (text) r.text = text
    // 自动抽取只产生 candidate；已有的 active（人工维护的静态偏好）不被候选覆盖降级。
    if (status && !(status === 'candidate' && r.status === 'active')) r.status = status
    rows[i] = r
  } else {
    rows.push({ id: 'pref-' + topic, topic, text: text || topicText(topic), status, confidence, sources: source ? [source] : [], createdAt: at, lastConfirmedAt: at })
  }
  return rows
}

/** 初始化：静态偏好只留记忆指针（不再重复注入），再同步纠正台账。幂等。 */
export function bootstrapPreferences({ corrections = null, now = new Date().toISOString() } = {}) {
  let rows = readPreferences()
  if (!rows.length) {
    for (const [topic, source, text] of STATIC_PREFERENCES) rows = upsert(rows, { topic, text, source, confidence: 1, at: now })
  }
  rows = syncFromCorrections(rows, corrections ?? readCorrections(), now)
  writePreferences(rows)
  return rows
}

export function syncFromCorrections(rows = readPreferences(), corrections = [], now = new Date().toISOString()) {
  for (const c of corrections) {
    if (isMisjudgedCorrection(c)) continue
    const topics = topicsOf(c.snippet ?? c.cue ?? '')
    for (const topic of topics) rows = upsert(rows, { topic, source: `correction:seq=${c.seq}`, confidence: 0.8, status: 'candidate', at: now })
  }
  return rows
}

/** 从用户消息里的明确偏好陈述抽取（保守：只有出现明确偏好词才抽）。 */
export function syncFromUserText(text = '', meta = {}, now = new Date().toISOString()) {
  if (!/不要|别|必须|一律|只要|不能|不需要|以后|每次|禁止|避免/.test(String(text))) return readPreferences()
  const topics = topicsOf(text)
  if (!topics.length) return readPreferences()
  let rows = readPreferences()
  for (const topic of topics) rows = upsert(rows, { topic, source: `message:${meta.sessionId ?? ''}:${meta.seq ?? ''}`, confidence: 0.6, status: 'candidate', at: now })
  writePreferences(rows)
  return rows
}

export function activePreferences(rows = readPreferences()) {
  return rows.filter((r) => r.status === 'active')
}

if (process.argv[1]?.endsWith('preferences.mjs')) {
  const rows = bootstrapPreferences()
  console.log(JSON.stringify({ total: rows.length, active: activePreferences(rows).length, topics: rows.map((r) => r.topic) }, null, 2))
}
