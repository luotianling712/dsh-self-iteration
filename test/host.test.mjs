import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, statusText } from '../packages/host/index.js'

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
