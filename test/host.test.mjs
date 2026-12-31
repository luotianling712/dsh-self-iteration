import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 测试不得写生产数据：data-dir.mjs 在 import 时读 env，必须先设 env 再动态 import host。
process.env.DSH_SELF_ITERATION_DATA_DIR = mkdtempSync(join(tmpdir(), 'si-host-data-'))
const { apply, statusText, parseCloseoutResult, CHILD_ENV } = await import('../packages/host/index.js')

test('Electron 宿主的子进程必须显式以 node 模式运行（不靠继承 ELECTRON_RUN_AS_NODE）', () => {
  assert.equal(CHILD_ENV.ELECTRON_RUN_AS_NODE, '1')
})

// 收尾子进程要在真实工作区上跑全套机检（含扫会话、凭据备份），实测单跑约14.6秒；
// 全量测试并行时更慢，15秒上限只剩约0.4秒余量会偶发超时（2026-12-31 5次里3次红）。放宽到45秒只等结果、不降判据。
async function waitFor(file, ms = 45000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (existsSync(file)) {
      const txt = readFileSync(file, 'utf8').trim()
      if (txt) return txt
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return null
}

test('apply 注册 systemPrompt.section 与 session/event', () => {
  const sections = []
  let handler = null
  const ctx = {
    systemPrompt: { section: (s) => sections.push(s) },
    on: (name, fn) => { if (name === 'session/event') handler = fn },
  }
  apply(ctx, { dataDir: mkdtempSync(join(tmpdir(), 'si-')) })
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'self-iteration')
  assert.equal(typeof sections[0].text, 'function')
  assert.equal(typeof handler, 'function')
})

test('turn/end 异步跑机检并写入 closeout.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'si-'))
  let handler = null
  const ctx = { on: (_, fn) => { handler = fn } }
  apply(ctx, { dataDir: dir, workspaceDir: process.cwd() })
  handler({}, { type: 'turn/end' })
  const f = join(dir, 'closeout.jsonl')
  const txt = await waitFor(f)
  assert.ok(txt, 'closeout.jsonl 未生成')
  const rec = JSON.parse(txt.split('\n').pop())
  assert.equal(typeof rec.proactiveExit, 'number')
  assert.equal(typeof rec.correctionsOpen, 'number')
  assert.ok(['ok', 'failed', 'interrupted', 'parse-error'].includes(rec.outcome), 'closeout 记录必须带 outcome')
})

test('收尾输出解析：真红记 failed，被打断不记 failed，正常退出无 JSON 记 parse-error', () => {
  const ok = parseCloseoutResult(JSON.stringify({ ok: true, proactiveExit: 0, correctionsOpen: 0, severity: { pass: 3, blocking: 0, advisory: 0, skipped: 0 } }), { code: 0 })
  assert.equal(ok.outcome, 'ok')
  assert.equal(ok.failed, false)
  const red = parseCloseoutResult(JSON.stringify({ ok: false, proactiveExit: 2, correctionsOpen: 1, severity: { pass: 1, blocking: 1, advisory: 0, skipped: 0 }, issues: ['机检 host-fingerprint'] }), { code: 2 })
  assert.equal(red.outcome, 'failed')
  assert.equal(red.failed, true)
  assert.equal(red.proactiveExit, 2)
  assert.equal(red.correctionsOpen, 1)
  // 宿主退出/重启把收尾子进程杀掉：stdout 截断且进程非 0 退出 → interrupted，不得算作机检红
  const cut = parseCloseoutResult('{\n  "ok": true,\n  "checkedAt": "2026-', { code: 1, signal: null })
  assert.equal(cut.outcome, 'interrupted')
  assert.equal(cut.failed, false)
  assert.equal(cut.proactiveExit, 0)
  assert.match(cut.tail, /非机检红/)
  // 进程正常退出却拿不到 JSON → 真异常，仍记失败
  const broken = parseCloseoutResult('boom', { code: 0 })
  assert.equal(broken.outcome, 'parse-error')
  assert.equal(broken.failed, true)
})

test('撤销通道与收尾检查器可独立运行且可审计', async () => {
  const { runCloseout } = await import('../packages/core/lib/closeout.mjs')
  const { status } = await import('../packages/core/lib/revocation.mjs')
  const r = await runCloseout({ autoRepair: false })
  assert.equal(typeof r.ok, 'boolean')
  assert.equal(typeof r.proactiveExit, 'number')
  assert.equal(r.proactiveChecks > 20, true)
  const st = status()
  assert.equal(st.ok, true)
  assert.equal(typeof st.revocations, 'number')
})

test('未闭环纠错会让注入文本出现告警', () => {
  const dir = mkdtempSync(join(tmpdir(), 'si-'))
  writeFileSync(join(dir, 'corrections.jsonl'), JSON.stringify({ seq: 1, at: Date.now(), cue: '测试', snippet: 'x', status: 'open' }) + '\n')
  const ctx = { on: () => {} }
  apply(ctx, { dataDir: dir })
  const text = statusText(true)
  assert.match(text, /1 条用户纠正未闭环/)
})

test('非 turn/end 事件不写台账', () => {
  const dir = mkdtempSync(join(tmpdir(), 'si-'))
  let handler = null
  apply({ on: (_, fn) => { handler = fn } }, { dataDir: dir })
  handler({}, { type: 'assistant/message' })
  assert.equal(existsSync(join(dir, 'closeout.jsonl')), false)
})

test('信号采集：只采真实用户消息，系统注入不计入；工具失败取自 tool/result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'si-'))
  let handler = null
  apply({ on: (_, fn) => { handler = fn } }, { dataDir: dir })
  const sid = 's-signal-' + Date.now()
  const session = { id: sid, header: { cwd: process.cwd() } }
  handler(session, { type: 'user/message', data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>时间</system-reminder>' }] } })
  handler(session, { type: 'user/message', data: { source: { kind: 'dsh-recall-check' }, content: [{ type: 'text', text: '[记忆自检] 本轮检查' }] } })
  handler(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[自动交接] 本会话上下文压力已到上限' }] } })
  const userText = '帮我把这个插件改一下'
  handler(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } })
  handler(session, { type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: {} } })
  handler(session, { type: 'tool/result', data: { error: 'boom', message: {}, step: 1, turn: 1 } })
  const st = JSON.parse(readFileSync(join(process.env.DSH_SELF_ITERATION_DATA_DIR, 'signals-state.json'), 'utf8'))[sid]
  assert.equal(st.userChars, userText.length)
  assert.deepEqual(st.tools, ['pwsh'])
  assert.equal(st.toolFailures, 1)
})
