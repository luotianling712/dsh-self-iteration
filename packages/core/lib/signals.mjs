#!/usr/bin/env node
// 信号层：把「每轮实际发生了什么」结构化沉淀，作为学习用户习惯的原料。
// 现有 dataDir 只有 corrections（用户显式纠正）与 closeout（检查结果），
// 缺的是每轮的任务类型、追问行为、工具使用、回复体量——没有这些就无法学习习惯。
// 只读事件对象，写 signals.jsonl；不修改任何用户数据。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

const SIGNALS = join(DATA_DIR, 'signals.jsonl')
const STATE = join(DATA_DIR, 'signals-state.json')

/** 任务类型启发式：先看工具与关键词，不调模型（零成本）。 */
export function classifyTask(text = '', tools = []) {
  const t = String(text)
  const toolNames = tools.map((x) => String(x).toLowerCase()).join(',')
  if (/dlsite|翻译|puted|labelplus|rj0|ラベル|译文/i.test(t) || /dlsite/.test(toolNames)) return 'dlsite-translation'
  if (/论文|开题|答辩|导师|文献|格式/i.test(t)) return 'thesis'
  if (/插件|plugin|cordis|dsh|bundle|记忆中枢/i.test(t) || /plugin/.test(toolNames)) return 'dsh-plugin'
  if (/服务器|oci|oracle|代理|clash|ssh|tun|netdata|cockpit/i.test(t)) return 'ops'
  if (/笔记|记忆|memory|note/i.test(t) || /memory_|note_/.test(toolNames)) return 'memory-curation'
  if (/测评|评测|review/i.test(t)) return 'game-review'
  return 'qa'
}

/** 追问判定：与上一轮用户消息共享足够关键词 → 视为同话题追问（隐性"上轮没答到位"信号）。 */
export function isFollowUp(prevText = '', curText = '') {
  // 中文没有空格分隔，按空白切词会整句变成一个 token，导致永远判不出追问。
  // 改为：含 CJK 时用字符二元组，其余按空白切词取 ≥2 长度的词。
  const tokens = (s) => {
    const t = String(s).toLowerCase()
    const out = new Set()
    for (const seg of t.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
      if (/[\u3400-\u9fff]/.test(seg)) {
        const chars = Array.from(seg)
        for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1])
        if (chars.length === 1) out.add(chars[0])
      } else if (seg.length >= 2) out.add(seg)
    }
    return out
  }
  const a = tokens(prevText)
  const b = [...tokens(curText)]
  if (!a.size || !b.length) return false
  let hit = 0
  for (const w of b) if (a.has(w)) hit += 1
  return b.length >= 3 && hit / b.length >= 0.35
}

const nowIso = () => new Date().toISOString()

/** 有效信号：必须有真实会话 id，且该轮至少留下了用户文本、回复文本或工具调用之一。 */
export function isValidSignal(s) {
  if (!s || typeof s !== 'object') return false
  if (s.sessionId === 'unknown') return false
  return (Number(s.userChars) > 0) || (Number(s.assistantChars) > 0) || (Array.isArray(s.tools) && s.tools.length > 0)
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return {} }
}
function saveState(s) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(STATE, JSON.stringify(s, null, 2), 'utf8') } catch {}
}

/** 记录单个事件（幂等：同一轮的同一事件不重复记）。返回本轮的滚动状态。 */
export function recordEvent(session, event, opts = {}) {
  const sid = session?.id
  // 没有会话 id 的事件无法归轮：不写 'unknown' 占位，避免空轮污染画像。
  if (!sid) return { skipped: true, reason: 'no-session-id' }
  const st = loadState()
  const cur = st[sid] ?? { lastUserText: '', turnStart: 0, tools: [], toolFailures: 0, assistantChars: 0, userChars: 0, followUp: false, events: 0 }
  const type = event?.type
  if (type === 'user/message') {
    const text = opts.text ?? ''
    if (cur.lastUserText && text) cur.followUp = isFollowUp(cur.lastUserText, text)
    if (text) cur.lastUserText = text
    cur.userChars += String(text).length
    cur.turnStart = cur.turnStart || Date.now()
    cur.events += 1
  } else if (type === 'tool/call') {
    const name = opts.toolName ?? ''
    if (name) cur.tools.push(name)
    if (opts.failed) cur.toolFailures += 1
    cur.events += 1
  } else if (type === 'tool/result') {
    // 工具失败只出现在 tool/result（data.error）；tool/call 本身没有 failed 字段。
    if (opts.failed) cur.toolFailures += 1
    cur.events += 1
  } else if (type === 'assistant/message') {
    cur.assistantChars += (opts.chars ?? 0)
    cur.events += 1
  } else if (type === 'turn/end') {
    const rec = {
      at: nowIso(),
      sessionId: sid,
      cwd: opts.cwd ?? session?.header?.cwd ?? '',
      task: classifyTask(cur.lastUserText, cur.tools),
      userChars: cur.userChars,
      assistantChars: cur.assistantChars,
      tools: cur.tools.slice(0, 40),
      toolFailures: cur.toolFailures,
      followUp: cur.followUp,
      durationMs: cur.turnStart ? Date.now() - cur.turnStart : null,
      events: cur.events,
    }
    const valid = (cur.userChars > 0) || (cur.assistantChars > 0) || cur.tools.length > 0
    if (valid) {
      try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(SIGNALS, JSON.stringify(rec) + '\n', 'utf8') } catch {}
    }
    delete st[sid]
    saveState(st)
    return valid ? { recorded: rec } : { skipped: true, reason: 'empty-turn' }
  }
  st[sid] = cur
  saveState(st)
  return { state: cur }
}

export function readSignals(limit = 300) {
  if (!existsSync(SIGNALS)) return []
  const lines = readFileSync(SIGNALS, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  const rows = []
  for (const l of lines.slice(-limit)) { try { rows.push(JSON.parse(l)) } catch {} }
  return rows
}

if (process.argv[1]?.endsWith('signals.mjs')) {
  const rows = readSignals(500)
  console.log(JSON.stringify({ total: rows.length, sample: rows.slice(-3) }, null, 2))
}
