import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 测试不得写生产数据：data-dir.mjs 在 import 时读 env，必须先设 env 再动态 import host。
process.env.DSH_SELF_ITERATION_DATA_DIR = mkdtempSync(join(tmpdir(), 'si-host-data-'))
const { apply, statusText } = await import('../packages/host/index.js')

async function waitFor(file, ms = 15000) {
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
