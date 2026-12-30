import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 用临时 dataDir 隔离：信号/画像/策略测试不得写生产状态
const dir = mkdtempSync(join(tmpdir(), 'si-learn-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = dir

test('信号层：任务分类与追问判定', async () => {
  const { classifyTask, isFollowUp } = await import('../packages/core/lib/signals.mjs')
  assert.equal(classifyTask('帮我把这个 RJ 作品翻译一下'), 'dlsite-translation')
  assert.equal(classifyTask('论文开题报告要改了'), 'thesis')
  assert.equal(classifyTask('这个插件装不上', ['plugin_manager']), 'dsh-plugin')
  assert.equal(classifyTask('服务器 ssh 连不上'), 'ops')
  assert.equal(classifyTask('你好'), 'qa')
  assert.equal(isFollowUp('这个插件装不上怎么办', '这个插件还是装不上'), true)
  assert.equal(isFollowUp('翻译这一页', '今天天气怎么样'), false)
})

test('信号层：事件累积成轮级记录并落盘', async () => {
  const { recordEvent, readSignals } = await import('../packages/core/lib/signals.mjs')
  const session = { id: 's-test', header: { cwd: '/tmp/x' } }
  recordEvent(session, { type: 'user/message' }, { text: '把插件改一下' })
  recordEvent(session, { type: 'tool/call' }, { toolName: 'plugin_manager' })
  recordEvent(session, { type: 'assistant/message' }, { chars: 1200 })
  const r = recordEvent(session, { type: 'turn/end' }, { cwd: '/tmp/x' })
  assert.ok(r.recorded, '应产出轮级记录')
  assert.equal(r.recorded.task, 'dsh-plugin')
  assert.equal(r.recorded.assistantChars, 1200)
  assert.ok(readSignals(50).length >= 1)
  assert.ok(existsSync(join(dir, 'signals.jsonl')))
})

test('画像层：聚合出任务分布、追问率、纠正热点、详略倾向', async () => {
  const { buildProfile, correctionHotspots } = await import('../packages/core/lib/profile.mjs')
  const signals = [
    { at: new Date().toISOString(), task: 'qa', userChars: 10, assistantChars: 120, followUp: true, tools: ['Bash'], toolFailures: 0 },
    { at: new Date().toISOString(), task: 'qa', userChars: 12, assistantChars: 200, followUp: true, tools: ['Bash'], toolFailures: 1 },
    { at: new Date().toISOString(), task: 'ops', userChars: 30, assistantChars: 300, followUp: false, tools: [], toolFailures: 0 },
  ]
  const corrections = [{ snippet: '我说的是 Cockpit，你在检查什么' }, { snippet: '你又自己发挥了' }]
  const p = buildProfile({ signals, corrections })
  assert.equal(p.turns, 3)
  assert.equal(p.dominantTask, 'qa')
  assert.ok(p.followUpRate > 0.5)
  assert.equal(correctionHotspots(corrections).ambiguity, 1)
  assert.equal(correctionHotspots(corrections).overreach, 1)
  assert.ok(['too-verbose', 'balanced', 'concise-works'].includes(p.verbosityHint))
  assert.ok(existsSync(join(dir, 'profile.json')))
})

test('策略层：短问优先澄清、工程档不降级、注入≤2条', async () => {
  const { deriveStrategy, strategyText } = await import('../packages/core/lib/strategy.mjs')
  const profile = { turns: 20, verbosityHint: 'too-verbose', followUpRate: 0.3, correctionHotspots: { ambiguity: 3 } }
  const short = deriveStrategy(profile, '看下这个')
  assert.equal(short.tier, 'light')
  assert.ok(short.rules.some((r) => /先确认对象|先问/.test(r)))
  const eng = deriveStrategy(profile, '按最优方案把插件改完并验收')
  assert.equal(eng.tier, 'engineering')
  const text = strategyText(short)
  assert.ok(text.startsWith('【自适应】'))
  assert.ok(text.split('；').length <= 2, '最多 2 条规则，避免反向增加噪声')
})

test('空画像不产生注入噪声', async () => {
  const { deriveStrategy, strategyText } = await import('../packages/core/lib/strategy.mjs')
  const s = deriveStrategy({ turns: 0 }, '')
  assert.equal(strategyText(s).length, 0)
})

test('信号层：空轮与无 sessionId 不落盘，有效轮才入库', async () => {
  const { recordEvent, readSignals, isValidSignal } = await import('../packages/core/lib/signals.mjs')
  const before = readSignals(500).length
  // 没有 session.id：不写 unknown 占位
  assert.equal(recordEvent(undefined, { type: 'user/message' }, { text: '你好' }).skipped, true)
  // 有 id 但整轮没有用户文本/回复/工具：空轮不写
  const empty = { id: 's-empty' }
  recordEvent(empty, { type: 'user/message' }, { text: '' })
  assert.equal(recordEvent(empty, { type: 'turn/end' }, {}).skipped, true)
  assert.equal(readSignals(500).length, before)
  assert.equal(isValidSignal({ sessionId: 'unknown', userChars: 0 }), false)
  assert.equal(isValidSignal({ sessionId: 's', userChars: 0, assistantChars: 0, tools: [] }), false)
  assert.equal(isValidSignal({ sessionId: 's', userChars: 10, assistantChars: 0, tools: [] }), true)
  // 有效轮正常入库
  const ok = { id: 's-ok' }
  recordEvent(ok, { type: 'user/message' }, { text: '把插件改一下' })
  recordEvent(ok, { type: 'assistant/message' }, { chars: 100 })
  const r = recordEvent(ok, { type: 'turn/end' }, {})
  assert.equal(r.recorded.userChars, 6)
  assert.equal(r.recorded.assistantChars, 100)
})

test('信号层：工具失败来自 tool/result 的 failed 标记', async () => {
  const { recordEvent } = await import('../packages/core/lib/signals.mjs')
  const s = { id: 's-fail' }
  recordEvent(s, { type: 'user/message' }, { text: '跑一下测试' })
  recordEvent(s, { type: 'tool/call' }, { toolName: 'pwsh' })
  recordEvent(s, { type: 'tool/result' }, { failed: true })
  const r = recordEvent(s, { type: 'turn/end' }, {})
  assert.equal(r.recorded.toolFailures, 1)
  assert.deepEqual(r.recorded.tools, ['pwsh'])
})

test('画像层：过滤空轮与 unknown 脏信号', async () => {
  const { buildProfile } = await import('../packages/core/lib/profile.mjs')
  const p = buildProfile({
    signals: [
      { sessionId: 'unknown', task: 'qa', userChars: 0, assistantChars: 0, tools: [] },
      { sessionId: 's-1', task: 'ops', userChars: 20, assistantChars: 300, tools: ['pwsh'], toolFailures: 0, followUp: false },
    ],
    corrections: [],
  })
  assert.equal(p.turns, 1)
  assert.equal(p.dominantTask, 'ops')
})

test('纠正台账：多帧 zstd 日志全部解出', async () => {
  const { zstdCompressSync } = await import('node:zlib')
  const { decodeZstdMultiFrame } = await import('../packages/core/lib/corrections.mjs')
  const a = JSON.stringify({ type: 'session', id: 's' }) + '\n'
  const b = JSON.stringify({ type: 'user/message', seq: 1, text: '你好' }) + '\n'
  const buf = Buffer.concat([zstdCompressSync(Buffer.from(a)), zstdCompressSync(Buffer.from(b))])
  const out = decodeZstdMultiFrame(buf)
  assert.ok(out.includes('"type":"session"'))
  assert.ok(out.includes('"type":"user/message"'))
  assert.ok(out.includes('"seq":1'))
})

test('纠正台账：授权指令不误判为纠正，真实纠正仍命中', async () => {
  const { detect } = await import('../packages/core/lib/corrections.mjs')
  const hits = detect([
    { seq: 1, text: '我说过你也是系统的一部分，所以你的行为也算系统的行为。你问我具体指哪几个维度，就是我的所有日常使用习惯，我不做限制，你自己评判最优解。你可以联网搜索相关知识学习，用来完善自己的方案，我给你最高权限，如果遇到需要登录才能阅读的知识，可以让我登录' },
    { seq: 2, text: '我说了要一次性做完，只要成果，你是没理解我的话吗' },
    { seq: 3, text: '我说的是Cockpit，你在检查什么去了，你再这样我真要生气了' },
    { seq: 4, text: '为什么你要我提醒才把这个修复' },
  ])
  assert.deepEqual(hits.map((h) => h.seq), [2, 3, 4])
})
