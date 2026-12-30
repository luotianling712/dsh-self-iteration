#!/usr/bin/env node
// 信号层：把「每轮实际发生了什么」结构化沉淀，作为学习用户习惯的原料。
// 只统计真实用户轮次：过滤系统注入/交接文本；空轮、无会话 id 不落盘；
// assistantChars 取该轮最终回复（最后一条 assistant/message），不再累加过程消息。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { classifyInstruction } from './instruction.mjs'

const SIGNALS = join(DATA_DIR, 'signals.jsonl')
const STATE = join(DATA_DIR, 'signals-state.json')
export const SCHEMA_VERSION = 2

// 任务类型：文本关键词权重高于工具（工具只在文本无命中时才用），避免「讨论方案时调用了记忆工具」被判成 memory-curation。
const TASK_TEXT = {
  'dsh-plugin': /插件|plugin|cordis|dsh|bundle|记忆中枢|自迭代|self-iteration|宿主|hook/i,
  'dlsite-translation': /dlsite|翻译|puted|labelplus|rj0|ラベル|译文|译者/i,
  thesis: /论文|开题|答辩|导师|文献|初稿|参考文献|摘要|致谢/i,
  ops: /服务器|oci|oracle|代理|clash|ssh|tun|netdata|cockpit|端口|隧道|部署|docker/i,
  'memory-curation': /笔记|记忆库|记忆中枢|memory|note|记忆维护|记忆体检|索引/i,
  'game-review': /测评|评测|review|评分|小黑盒|steam/i,
  'computer-use': /桌面|浏览器|截图|点击|界面|窗口|prts|主题/i,
  qa: /^(你好|您好|谢谢|在吗)|解释一下|是什么意思|为什么|是什么|怎么理解|有什么区别/i,
}
const TASK_TOOLS = {
  'dsh-plugin': /plugin/i,
  'dlsite-translation': /dlsite|labelplus/i,
  ops: /ssh|cua/i,
  'memory-curation': /memory_|note_/i,
  'computer-use': /cua_/i,
}

/** 多标签任务分类 + 置信度；不确定时返回 unknown，不硬归 qa 兜底。 */
export function classifyTaskDetail(text = '', tools = []) {
  const t = String(text)
  const toolNames = tools.map((x) => String(x)).join(',')
  const scores = {}
  let textHit = false
  for (const [label, re] of Object.entries(TASK_TEXT)) {
    const m = t.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))
    if (m && m.length) { scores[label] = (scores[label] ?? 0) + 2 * Math.min(m.length, 3); textHit = true }
  }
  if (!textHit) {
    for (const [label, re] of Object.entries(TASK_TOOLS)) if (re.test(toolNames)) scores[label] = (scores[label] ?? 0) + 1
  }
  const entries = Object.entries(scores).sort((a, b) => b[1] - a[1])
  if (!entries.length) return { primary: 'unknown', labels: [], confidence: 0 }
  const [primary, top] = entries[0]
  const total = entries.reduce((a, [, s]) => a + s, 0)
  const confidence = +(top / Math.max(total, 1)).toFixed(2)
  if (confidence < 0.4) return { primary: 'unknown', labels: entries.map((e) => e[0]), confidence }
  return { primary, labels: entries.filter(([, s]) => s >= top * 0.5).map((e) => e[0]), confidence }
}

export function classifyTask(text = '', tools = []) {
  return classifyTaskDetail(text, tools).primary
}

/** 追问判定：与上一轮用户消息共享足够关键词 → 视为同话题追问（隐性"上轮没答到位"信号）。 */
export function isFollowUp(prevText = '', curText = '') {
  // 显式追问标记（继续/还有/然后/那…）直接算追问；其余用二元组重合。
  if (/^(继续|还有|然后|那|所以|但是|另外|再|还是|接着说|往下|具体|为什么|怎么)/.test(String(curText).trim())) return true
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

function tokenSet(s) {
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

/** 重复要求：与历史某条用户消息高度重合（≥0.7），隐性「上次没做到」信号。 */
export function isRepeatRequest(prevText = '', curText = '') {
  const a = tokenSet(prevText)
  const b = [...tokenSet(curText)]
  if (!a.size || b.length < 3) return false
  let hit = 0
  for (const w of b) if (a.has(w)) hit += 1
  return hit / b.length >= 0.7
}

const nowIso = () => new Date().toISOString()

/** 系统生成的 user/message（即使 source.kind=user）不计入用户信号。 */
export function isSystemUserText(text = '') {
  return /^\s*\[(会话交接|自动交接|记忆自检)\]|^\s*<system-reminder>/.test(String(text))
}

/** 有效信号：必须有真实会话 id 与真实用户文本（无用户消息的自动续跑轮不进画像）。 */
export function isValidSignal(s) {
  if (!s || typeof s !== 'object') return false
  if (s.sessionId === 'unknown') return false
  return Number(s.userChars) > 0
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
  const cur = st[sid] ?? { lastUserText: '', prevTexts: [], turnStart: 0, tools: [], toolFailures: 0, assistantChars: 0, assistantMsgs: 0, userChars: 0, followUp: false, switchTopic: false, repeatRequest: false, events: 0, instructionKind: 'unknown' }
  const type = event?.type
  if (type === 'user/message') {
    const text = opts.text ?? ''
    if (text) {
      const prev = cur.lastUserText
      cur.followUp = prev ? isFollowUp(prev, text) : false
      // 隐性信号：换题（相邻消息不共享关键词）、重复要求（与更早消息高度重合）。
      cur.switchTopic = prev ? !cur.followUp : false
      cur.repeatRequest = (cur.prevTexts ?? []).some((t) => t !== prev && isRepeatRequest(t, text))
      cur.prevTexts = [...(cur.prevTexts ?? []), text].slice(-5)
      cur.lastUserText = text
    }
    cur.userChars += String(text).length
    cur.instructionKind = classifyInstruction(text).kind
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
    // 只保留该轮最后一条 assistant/message 的字数（最终回复），不累加过程消息。
    cur.assistantChars = Number(opts.chars ?? 0)
    cur.assistantMsgs = (cur.assistantMsgs ?? 0) + 1
    cur.events += 1
  } else if (type === 'turn/end') {
    const detail = classifyTaskDetail(cur.lastUserText, cur.tools)
    const durationMs = cur.turnStart ? Date.now() - cur.turnStart : null
    const rec = {
      at: nowIso(),
      schemaVersion: SCHEMA_VERSION,
      sessionId: sid,
      cwd: opts.cwd ?? session?.header?.cwd ?? '',
      task: detail.primary,
      taskLabels: detail.labels,
      taskConfidence: detail.confidence,
      instructionKind: cur.instructionKind ?? 'unknown',
      userChars: cur.userChars,
      assistantChars: cur.assistantChars,
      assistantMsgs: cur.assistantMsgs ?? 0,
      tools: cur.tools.slice(0, 40),
      toolFailures: cur.toolFailures,
      followUp: cur.followUp,
      switchTopic: cur.switchTopic === true,
      repeatRequest: cur.repeatRequest === true,
      fastEnd: durationMs !== null && durationMs < 5000,
      interrupted: /abort|cancel|interrupt|stop/i.test(String(opts.reason ?? '')),
      reason: opts.reason ?? '',
      durationMs,
      events: cur.events,
    }
    const valid = Number(cur.userChars) > 0
    if (valid) {
      try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(SIGNALS, JSON.stringify(rec) + '\n', 'utf8') } catch {}
    }
    delete st[sid]
    saveState(st)
    return valid ? { recorded: rec } : { skipped: true, reason: 'no-user-message' }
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
