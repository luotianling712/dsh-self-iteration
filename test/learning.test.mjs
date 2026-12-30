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
  assert.equal(correctionHotspots(corrections).objectScope, 1)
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

test('指令类型：短指令不是歧义，指代不明才标记 ambiguous', async () => {
  const { classifyInstruction } = await import('../packages/core/lib/instruction.mjs')
  for (const t of ['继续', '重启吧', '按最优方案做', '按最优方案执行']) {
    const r = classifyInstruction(t)
    assert.equal(r.kind === 'instruction' || r.kind === 'authorization', true, t)
    assert.equal(r.ambiguous, false, t)
  }
  assert.equal(classifyInstruction('把那个弄一下').ambiguous, true)
  assert.equal(classifyInstruction('把那个弄一下').kind, 'instruction')
  assert.equal(classifyInstruction('为什么报错500').question, true)
  assert.equal(classifyInstruction('你好').greeting, true)
  assert.equal(classifyInstruction('我说的是整体功能运行，不是局部').correction, true)
  assert.equal(classifyInstruction('按照最优方案执行').ambiguous, false)
})

test('策略：明确短指令不注入先澄清；指代不明才注入；工程必实测；轻问答直答', async () => {
  const { deriveStrategy, strategyText } = await import('../packages/core/lib/strategy.mjs')
  const profile = { turns: 20, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: false, correctionHotspots: { ambiguity: 3, overreach: 1 } }
  for (const t of ['继续', '重启吧', '你好', '为什么报错500']) {
    const s = deriveStrategy(profile, t, { ruleStatus: {} })
    assert.equal(s.ruleIds.includes('R2'), false, t)
  }
  assert.equal(deriveStrategy(profile, '把那个弄一下', { ruleStatus: {} }).ruleIds.includes('R2'), true)
  const eng = deriveStrategy(profile, '按最优方案把插件改完并验收', { ruleStatus: {} })
  assert.equal(eng.tier, 'engineering')
  assert.equal(eng.ruleIds.includes('R3'), true)
  const light = deriveStrategy(profile, '你好', { ruleStatus: {} })
  assert.equal(light.ruleIds.includes('R7'), true)
  // R7 收紧：诊断类短问句不注轻问答（实验 exp-5f3224100c 的样本）
  assert.equal(deriveStrategy(profile, '为什么报错500', { ruleStatus: {} }).ruleIds.includes('R7'), false)
  // 停用规则不注入
  assert.equal(deriveStrategy(profile, '把那个弄一下', { ruleStatus: { R2: { status: 'disabled' } } }).ruleIds.includes('R2'), false)
  // 无有效画像不注入
  assert.equal(strategyText(deriveStrategy({ turns: 0 }, '把那个弄一下')).length, 0)
  // 最多 2 条
  assert.ok(deriveStrategy(profile, '把那个弄一下', { ruleStatus: {} }).rules.length <= 2)
})

test('画像热点：已闭环超30天不计、近30天降权、误判剔除', async () => {
  const { correctionHotspots } = await import('../packages/core/lib/profile.mjs')
  const now = Date.now()
  const day = 86400000
  const h = correctionHotspots([
    { seq: 1, snippet: '你又自己发挥了', status: 'closed', closedAt: now - 40 * day },
    { seq: 2, snippet: '你又自己发挥了', status: 'closed', closedAt: now - 2 * day },
    { seq: 3, snippet: '我说的是 Cockpit', status: 'closed', closedAt: now, note: '授权指令误入台账（非纠正）' },
    { seq: 4, snippet: '我说的是 Cockpit', status: 'open' },
  ], now)
  assert.equal(h.overreach, 0.3)
  assert.equal(h.objectScope, 1)
})

test('偏好记忆层：静态偏好只留指针、纠正同步、误判不计、明确偏好可抽取', async () => {
  const { bootstrapPreferences, readPreferences, syncFromUserText, activePreferences } = await import('../packages/core/lib/preferences.mjs')
  const rows = bootstrapPreferences({ corrections: [
    { seq: 1, snippet: '我说了要一次性做完，只要成果，你是没理解我的话吗', status: 'open' },
    { seq: 2, snippet: '我说过你也是系统的一部分，我不做限制，你自己评判最优解', status: 'closed', note: '授权指令误入台账（非纠正）' },
  ], now: new Date().toISOString() })
  assert.ok(rows.length >= 8)
  assert.ok(activePreferences(rows).some((r) => r.topic === 'pace-once'))
  assert.ok(rows.some((r) => r.sources.includes('correction:seq=1')))
  assert.equal(rows.some((r) => r.sources.includes('correction:seq=2')), false)
  syncFromUserText('以后不要自己发挥，别擅自扩展', { sessionId: 's', seq: 9 })
  const after = readPreferences()
  assert.ok(after.some((r) => r.topic === 'no-overreach'))
})

test('隐性信号：换题、重复要求、快速结束、打断', async () => {
  const { recordEvent, isRepeatRequest } = await import('../packages/core/lib/signals.mjs')
  assert.equal(isRepeatRequest('把插件改一下并跑测试', '把插件改一下并跑测试'), true)
  assert.equal(isRepeatRequest('把插件改一下并跑测试', '今天天气怎么样'), false)
  const s = { id: 's-implicit' }
  recordEvent(s, { type: 'user/message' }, { text: '把插件改一下并跑测试' })
  recordEvent(s, { type: 'user/message' }, { text: '今天天气怎么样' })
  recordEvent(s, { type: 'user/message' }, { text: '把插件改一下并跑测试' })
  const r = recordEvent(s, { type: 'turn/end' }, { reason: 'abort' })
  assert.equal(r.recorded.switchTopic, true)
  assert.equal(r.recorded.repeatRequest, true)
  assert.equal(r.recorded.fastEnd, true)
  assert.equal(r.recorded.interrupted, true)
})

test('策略收紧：指代有上文不算歧义；缺宾语才触发；长提问不注R7；泛化指令不注R3', async () => {
  const { deriveStrategy } = await import('../packages/core/lib/strategy.mjs')
  const { classifyInstruction } = await import('../packages/core/lib/instruction.mjs')
  const profile = { turns: 20, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: false, correctionHotspots: {} }
  assert.equal(classifyInstruction('将这个问题修复').ambiguous, false)
  assert.equal(classifyInstruction('帮我弄一下').ambiguous, true)
  assert.equal(classifyInstruction('这个分类是谁来执行，会不会造成错误').question, true)
  assert.equal(deriveStrategy(profile, '将这个问题修复', { ruleStatus: {} }).ruleIds.includes('R2'), false)
  assert.equal(deriveStrategy(profile, '帮我弄一下', { ruleStatus: {} }).ruleIds.includes('R2'), true)
  const longQ = '按照你的方案修改后，自迭代功能整体上究竟是如何一步一步运行的，请说明'
  assert.equal(deriveStrategy(profile, longQ, { ruleStatus: {} }).ruleIds.includes('R7'), false)
  assert.equal(deriveStrategy(profile, '按最优方案做', { ruleStatus: {} }).ruleIds.includes('R3'), false)
  assert.equal(deriveStrategy(profile, '按最优方案把插件改完并验收', { ruleStatus: {} }).ruleIds.includes('R3'), true)
})

test('隐藏套件：基准包含 hidden 分，旧档案无 hidden 时被候选接替', async () => {
  const { runHiddenSuite, scoreBenchmark, archiveVersion, adoptBest } = await import('../packages/core/lib/benchmark.mjs')
  const profile = { turns: 20, verbosityHint: 'balanced', followUpRate: 0, followUpCalibrated: false, correctionHotspots: {} }
  const h = runHiddenSuite(profile)
  assert.equal(h.score, 1, JSON.stringify(h.failures))
  const s = scoreBenchmark({ profile })
  assert.ok(s.hidden && s.hidden.score === 1)
  const r = archiveVersion({ label: 'hidden', change: 'x', score: s })
  assert.ok(r.version >= 1)
  const ad = adoptBest()
  assert.ok(ad.adopted >= 1)
})
