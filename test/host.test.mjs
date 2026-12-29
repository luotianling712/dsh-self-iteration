import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../packages/host/index.js'

test('turn/end 触发一次机检并写入 closeout.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-self-iteration-'))
  let handler = null
  const ctx = { on: (name, fn) => { if (name === 'session/event') handler = fn } }
  apply(ctx, { dataDir: dir, workspaceDir: process.cwd() })
  assert.equal(typeof handler, 'function', 'host 没有注册 session/event')
  handler({}, { type: 'turn/end' })
  const f = join(dir, 'closeout.jsonl')
  assert.ok(existsSync(f), 'closeout.jsonl 未生成')
  const last = readFileSync(f, 'utf8').trim().split('\n').pop()
  const rec = JSON.parse(last)
  assert.equal(typeof rec.proactiveExit, 'number')
  assert.equal(typeof rec.at, 'number')
})

test('非 turn/end 事件不写台账', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-self-iteration-'))
  let handler = null
  const ctx = { on: (name, fn) => { if (name === 'session/event') handler = fn } }
  apply(ctx, { dataDir: dir, workspaceDir: process.cwd() })
  handler({}, { type: 'assistant/message' })
  assert.equal(existsSync(join(dir, 'closeout.jsonl')), false)
})
